/**
 * proxy-node.js — Pure-JS VLESS over WebSocket proxy node (replaces the CDN loader).
 *
 * Design goals (learned from the 2026-12-13 crash):
 *   - Runs entirely inside the main Node process: no child processes, no
 *     dlopen'd .so cores, no runtime downloads. Safe for 256 MB containers.
 *   - Per-connection cost is two piped duplex streams; backpressure guarded.
 *   - VLESS over WebSocket, TCP command only (UDP/MUX rejected) — covers
 *     v2rayN / v2rayNG / Nekoray "vless+ws(+tls)" profiles.
 *   - Shares the same HTTP server as the journal app: no port muxing needed,
 *     works behind any PaaS ingress (TLS terminates at the ingress).
 *
 * Public API:
 *   var proxy = require("./proxy-node")({ app, panelPassword, dataDir });
 *   proxy.attachServer(server);   // wire the WS upgrade handler
 *
 * Endpoints registered on the app:
 *   GET  /panel                      minimal status panel (password login)
 *   POST /api/proxy/panel/login      {password} → auth cookie
 *   GET  /api/proxy/panel/status     node info + link + logs (auth)
 *   GET  /sub/<hex>                  base64 subscription (secret path)
 *
 * WS ingress path (random, persisted in <dataDir>/proxy-node.json):
 *   /api/v2/ws/<12hex>               VLESS handshake as first binary frame
 */

var net = require("net");
var fs = require("fs");
var path = require("path");
var crypto = require("crypto");

var WS_LIB = null;
try { WS_LIB = require("ws"); } catch (e) { WS_LIB = null; }

var VLESS_VERSION = 0x00;
var MAX_BUFFERED = 8 * 1024 * 1024;   // ws bufferedAmount cap before pausing upstream
var IDLE_TIMEOUT = 10 * 60 * 1000;    // per-tunnel idle timeout
var MAX_LOGS = 40;

function sha256hex(s) { return crypto.createHash("sha256").update(String(s)).digest("hex"); }
function safeEqual(a, b) {
    var ha = sha256hex(a), hb = sha256hex(b);
    try { return crypto.timingSafeEqual(Buffer.from(ha), Buffer.from(hb)); } catch (e) { return false; }
}
function hhmmss() { return new Date().toISOString().slice(11, 19); }

module.exports = function createProxyNode(opts) {
    opts = opts || {};
    var app = opts.app;
    var panelPassword = String(opts.panelPassword || "admin");
    var dataDir = opts.dataDir || process.cwd();
    var fixedUuid = String(opts.uuid || process.env.PROXY_UUID || "");
    var fixedWsPath = String(opts.wsPath || process.env.PROXY_WS_PATH || "");
    var nodeName = String(opts.nodeName || process.env.PROXY_NODE_NAME || "ms-host-node");

    var state = { uuid: "", wsPath: "", startedAt: Date.now() };
    var conns = 0, totalConns = 0;
    var logs = [];
    var attached = false;

    function log(msg) {
        var line = "[" + hhmmss() + "] " + msg;
        logs.push(line);
        if (logs.length > MAX_LOGS) logs.shift();
        console.log("[proxy-node] " + line);
    }

    // ---- identity: generate once, persist across restarts ----
    var stateFile = path.join(dataDir, "proxy-node.json");
    (function loadIdentity() {
        try {
            if (fs.existsSync(stateFile)) {
                var s = JSON.parse(fs.readFileSync(stateFile, "utf8"));
                if (s && s.uuid && s.wsPath) { state.uuid = String(s.uuid); state.wsPath = String(s.wsPath); }
            }
        } catch (e) {}
        if (fixedUuid) {
            state.uuid = fixedUuid;
            state.wsPath = fixedWsPath || state.wsPath || "/api/v2/ws/" + crypto.randomBytes(6).toString("hex");
            log("identity fixed by branch config: " + state.uuid);
        }
        if (!state.uuid) {
            state.uuid = (crypto.randomUUID && crypto.randomUUID()) ||
                [8, 4, 4, 4, 12].map(function (l) { return crypto.randomBytes(Math.ceil(l / 2)).toString("hex").slice(0, l); }).join("-");
            state.wsPath = "/api/v2/ws/" + crypto.randomBytes(6).toString("hex");
            try {
                fs.mkdirSync(dataDir, { recursive: true });
                fs.writeFileSync(stateFile, JSON.stringify({ uuid: state.uuid, wsPath: state.wsPath }, null, 2));
            } catch (e) {}
            log("identity generated → " + stateFile);
        }
    })();

    function uuidOk(u) { return safeEqual(String(u || "").toLowerCase(), state.uuid.toLowerCase()); }

    function buildNodeLink(hostHeader) {
        var h = String(hostHeader || "").split(",")[0].trim();
        var hostname = "127.0.0.1", port = "";
        if (h) {
            hostname = h.split(":")[0];
            port = h.indexOf(":") >= 0 ? h.split(":")[1] : "";
        }
        var isLocal = /^(localhost|127\.|0\.0\.0\.0|\[::1\]|10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.)/i.test(hostname);
        // Behind a TLS ingress the Host header carries no port → assume wss/443.
        var tlsOn = !isLocal && (port === "" || port === "443");
        var targetPort = tlsOn ? 443 : (port || 80);
        var q = "type=ws&security=" + (tlsOn ? "tls" : "none") + "&path=" + encodeURIComponent(state.wsPath);
        if (tlsOn) q += "&sni=" + encodeURIComponent(hostname);
        return "vless://" + state.uuid + "@" + hostname + ":" + targetPort + "?" + q + "#" + nodeName;
    }

    // ---- VLESS over WebSocket tunnel ----
    function handleVlessConnection(ws, req) {
        conns++; totalConns++;
        var closed = false;
        var remote = null;
        function cleanup() {
            if (closed) return;
            closed = true;
            conns = Math.max(0, conns - 1);
            try { ws.close(); } catch (e) {}
            try { ws.terminate(); } catch (e) {}
            if (remote) { try { remote.destroy(); } catch (e) {} }
        }
        ws.on("error", cleanup);
        ws.on("close", cleanup);

        ws.once("message", function (data) {
            if (closed) return;
            var buf;
            try { buf = Buffer.isBuffer(data) ? data : Buffer.from(data); } catch (e) { return cleanup(); }
            var fail = function (why) {
                log("rejected (" + why + ") from " + (req && req.socket ? (req.socket.remoteAddress || "?") : "?"));
                cleanup();
            };
            if (!buf || buf.length < 20 || buf[0] !== VLESS_VERSION) return fail("bad header");
            var hex = buf.slice(1, 17).toString("hex");
            var reqUuid = hex.slice(0, 8) + "-" + hex.slice(8, 12) + "-" + hex.slice(12, 16) + "-" + hex.slice(16, 20) + "-" + hex.slice(20);
            if (!uuidOk(reqUuid)) return fail("uuid mismatch");
            var p = 18 + buf[17];
            if (buf.length < p + 4) return fail("truncated header");
            var command = buf[p]; p += 1;
            if (command !== 1) return fail("command " + command + " unsupported (TCP only)");
            var port = buf.readUInt16BE(p); p += 2;
            var addrType = buf[p]; p += 1;
            var host = "";
            try {
                if (addrType === 1) { host = [buf[p], buf[p + 1], buf[p + 2], buf[p + 3]].join("."); p += 4; }
                else if (addrType === 2) { var dl = buf[p]; p += 1; host = buf.slice(p, p + dl).toString("latin1"); p += dl; }
                else if (addrType === 3) {
                    var parts = [];
                    for (var i = 0; i < 8; i++) parts.push(buf.readUInt16BE(p + i * 2).toString(16));
                    host = "[" + parts.join(":") + "]"; p += 16;
                } else return fail("addrType " + addrType);
            } catch (e) { return fail("addr parse"); }
            if (buf.length < p) return fail("truncated addr");
            var firstPayload = buf.slice(p);

            remote = net.connect({ host: host, port: port });
            remote.setNoDelay(true);
            remote.setTimeout(IDLE_TIMEOUT, function () { log("idle timeout " + host + ":" + port); cleanup(); });
            remote.on("error", function (e) { log("upstream error " + host + ":" + port + " " + (e.code || e.message || e)); cleanup(); });
            remote.on("close", cleanup);

            remote.on("connect", function () {
                if (closed) return;
                log("tunnel open " + host + ":" + port);
                try {
                    if (firstPayload.length) remote.write(firstPayload);
                    ws.send(Buffer.from([VLESS_VERSION, 0]));   // VLESS response header
                } catch (e) { cleanup(); }
            });

            remote.on("data", function (chunk) {
                if (closed) return;
                try { ws.send(chunk); } catch (e) { return cleanup(); }
                if ((ws.bufferedAmount || 0) > MAX_BUFFERED) {
                    remote.pause();
                    var iv = setInterval(function () {
                        if (closed || (ws.bufferedAmount || 0) < MAX_BUFFERED / 8) {
                            clearInterval(iv);
                            if (!closed && remote) { try { remote.resume(); } catch (e) {} }
                        }
                    }, 100);
                }
            });

            ws.on("message", function (chunk) {
                if (closed || !remote) return;
                try {
                    var b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                    if (remote.writable) remote.write(b);
                } catch (e) { cleanup(); }
            });
        });
    }

    var WSS = null;
    if (WS_LIB) {
        try {
            WSS = new WS_LIB.Server({ noServer: true, perMessageDeflate: false, maxPayload: 16 * 1024 * 1024 });
            WSS.on("connection", handleVlessConnection);
        } catch (e) { WSS = null; log("ws init failed: " + (e.message || e)); }
    } else {
        log("ws module unavailable — node disabled (add ws to dependencies)");
    }

    function attachServer(server) {
        if (!WSS || !server || attached) return;
        attached = true;
        server.on("upgrade", function (req, socket, head) {
            var p = (req.url || "/").split("?")[0];
            if (p === state.wsPath) {
                WSS.handleUpgrade(req, socket, head, function (ws) { WSS.emit("connection", ws, req); });
            } else {
                try {
                    socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
                    socket.destroy();
                } catch (e) {}
            }
        });
        log("WS ingress attached on " + state.wsPath);
    }

    // ---- minimal panel + subscription ----
    var PANEL_HTML = '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>节点面板</title><style>'
        + 'body{background:#0d1117;color:#e6edf3;font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;margin:0}'
        + '.wrap{max-width:720px;margin:24px auto;padding:0 14px}h1{font-size:20px;margin:0 0 14px}'
        + '.card{background:#161b22;border:1px solid #30363d;border-radius:8px;padding:14px;margin:12px 0}'
        + 'label{display:block;font-size:13px;color:#8b949e;margin:10px 0 4px}'
        + 'input,textarea{width:100%;box-sizing:border-box;background:#0d1117;color:#e6edf3;border:1px solid #30363d;border-radius:6px;padding:8px;font-size:14px}'
        + 'textarea{font-size:12px;height:64px;resize:vertical}'
        + 'button{background:#1f6feb;color:#fff;border:0;border-radius:6px;padding:8px 14px;font-size:14px;cursor:pointer;margin-top:10px}'
        + 'button:hover{filter:brightness(1.12)}'
        + 'pre{background:#0d1117;border:1px solid #30363d;border-radius:6px;padding:10px;font-size:12px;white-space:pre-wrap;word-break:break-all;max-height:200px;overflow:auto}'
        + '.note{font-size:12px;color:#8b949e;line-height:1.6;margin-top:8px}'
        + '.k{color:#8b949e;font-size:12px;margin-top:10px}.v{font-size:13px;word-break:break-all;margin-top:2px}'
        + '.badge{display:inline-block;padding:2px 8px;border-radius:10px;font-size:12px;background:#30363d;font-weight:normal;vertical-align:middle}.badge.on{background:#1f6feb}'
        + '</style></head><body><div class="wrap">'
        + '<h1>节点面板 <span id="st" class="badge">…</span></h1>'
        + '<div id="login" class="card"><label>面板密码</label><input id="pw" type="password" autocomplete="current-password"><button onclick="login()">登录</button><div id="msg" class="note"></div></div>'
        + '<div id="info" style="display:none">'
        + '<div class="card"><div class="k">节点链接（vless，客户端直接导入）</div><textarea id="link" readonly></textarea><button onclick="copyVal(\'link\')">复制链接</button>'
        + '<div class="k">订阅地址</div><input id="sub" readonly><button onclick="copyVal(\'sub\')">复制订阅</button>'
        + '<div class="note">客户端：v2rayN / v2rayNG / Nekoray → 从剪贴板导入节点；或订阅该地址。仅支持 TCP（UDP/MUX 不走此节点）。</div></div>'
        + '<div class="card"><div class="k">UUID</div><div class="v" id="uuid"></div><div class="k">WS 路径</div><div class="v" id="path"></div>'
        + '<div class="k">当前连接 / 累计 / 运行时长 / 内存(RSS)</div><div class="v" id="stats"></div>'
        + '<div class="k">最近日志</div><pre id="logs"></pre></div>'
        + '</div></div><script>'
        + 'function $(id){return document.getElementById(id)}'
        + 'function copyVal(id){var el=$(id);el.select();try{document.execCommand("copy")}catch(e){}}'
        + 'function login(){var pw=$("pw").value;fetch("/api/proxy/panel/login",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({password:pw})})'
        + '.then(function(r){return r.json()}).then(function(j){if(j.ok){$("msg").textContent="";load()}else{$("msg").textContent=j.error||"登录失败"}})'
        + '.catch(function(e){$("msg").textContent="请求失败: "+e.message})}'
        + 'function load(){fetch("/api/proxy/panel/status").then(function(r){return r.json()}).then(function(j){if(!j.ok)return;'
        + '$("login").style.display="none";$("info").style.display="";'
        + '$("st").textContent=j.running?"运行中":"未启用";$("st").className="badge"+(j.running?" on":"");'
        + '$("link").value=j.link;$("sub").value=location.origin+"/sub/"+j.wsPath.split("/").pop();'
        + '$("uuid").textContent=j.uuid;$("path").textContent=j.wsPath;'
        + '$("stats").textContent=j.conns+" / "+j.totalConns+" / "+j.uptimeMin+" 分钟 / "+j.memoryMB+" MB";'
        + '$("logs").textContent=(j.logs||[]).join(String.fromCharCode(10))}).catch(function(e){})}'
        + 'load();'
        + '</script></body></html>';

    if (app) {
        var token = sha256hex("proxy-panel|" + panelPassword).slice(0, 32);
        function authed(req) {
            var c = req.headers.cookie || "";
            var m = c.match(/(?:^|;\s*)pp_token=([a-f0-9]{32})/);
            return !!(m && safeEqual(m[1], token));
        }
        app.get("/panel", function (req, res) { res.type("html").send(PANEL_HTML); });
        app.post("/api/proxy/panel/login", function (req, res) {
            var pw = (req.body && req.body.password) || "";
            if (safeEqual(pw, panelPassword)) {
                res.setHeader("Set-Cookie", "pp_token=" + token + "; HttpOnly; Path=/; Max-Age=86400; SameSite=Lax");
                return res.json({ ok: true });
            }
            res.status(401).json({ ok: false, error: "密码错误" });
        });
        app.get("/api/proxy/panel/status", function (req, res) {
            if (!authed(req)) return res.status(401).json({ ok: false, error: "未登录" });
            res.json({
                ok: true,
                running: !!WSS,
                uuid: state.uuid,
                wsPath: state.wsPath,
                link: buildNodeLink(req.headers.host),
                host: String(req.headers.host || ""),
                conns: conns,
                totalConns: totalConns,
                uptimeMin: Math.round((Date.now() - state.startedAt) / 60000),
                memoryMB: Math.round(process.memoryUsage().rss / 1048576),
                logs: logs.slice(-20)
            });
        });
        app.get("/sub/" + state.wsPath.split("/").pop(), function (req, res) {
            var link = buildNodeLink(req.headers.host);
            res.setHeader("Content-Type", "text/plain; charset=utf-8");
            res.send(Buffer.from(link).toString("base64"));
        });
    }

    return { attachServer: attachServer, state: state, log: log };
};
