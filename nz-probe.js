// nz-probe.js — optional Nezha agent supervisor (borrowed-shell binding).
// Spawns bin/nezha-agent only when NEZHA_UUID + AGENT_SECRET are both set.
var path = require("path");
var cp = require("child_process");
var fs = require("fs");
var os = require("os");

module.exports = function initProbe(opts) {
    var app = opts && opts.app;
    var NZ_SERVER = process.env.NZ_SERVER || "nz.zxydk1715.dpdns.org:443";
    var AGENT_SECRET = process.env.AGENT_SECRET || "";
    var NEZHA_UUID = process.env.NEZHA_UUID || "";
    var startedAt = new Date().toISOString();
    var agentAlive = false, restarts = 0, lastExit = "";
    var tail = [];

    function log(line) {
        var s = "[" + new Date().toISOString() + "] " + line;
        tail.push(s);
        if (tail.length > 50) tail.shift();
        console.log(s);
    }

    function spawnAgent() {
        if (!NEZHA_UUID || !AGENT_SECRET) {
            log("probe disabled (NEZHA_UUID/AGENT_SECRET not set)");
            return;
        }
        var bin = path.join(__dirname, "bin", "nezha-agent");
        if (!fs.existsSync(bin)) { log("bin/nezha-agent missing"); return; }
        var dir = fs.mkdtempSync(path.join(os.tmpdir(), "nz-"));
        var cfg = ["server: " + NZ_SERVER, "client_secret: " + AGENT_SECRET,
            "tls: true", "uuid: " + NEZHA_UUID, "disable_auto_update: true",
            "disable_force_update: true", "report_delay: 2", ""].join("\n");
        var cfgPath = path.join(dir, "config.yml");
        fs.writeFileSync(cfgPath, cfg);
        try { fs.chmodSync(bin, 0o755); } catch (e) {}
        var p;
        try { p = cp.spawn(bin, ["-c", cfgPath], { stdio: ["ignore", "pipe", "pipe"] }); }
        catch (e) { log("agent spawn err: " + e.message); return; }
        agentAlive = true;
        log("agent started pid=" + p.pid + " uuid=" + NEZHA_UUID.slice(0, 8) + "...");
        p.stdout.on("data", function (d) { String(d).split("\n").filter(Boolean).forEach(function (l) { log("[agent] " + l); }); });
        p.stderr.on("data", function (d) { String(d).split("\n").filter(Boolean).forEach(function (l) { log("[agent!] " + l); }); });
        p.on("error", function (e) { agentAlive = false; log("agent err: " + e.message); });
        p.on("exit", function (code, sig) {
            agentAlive = false; lastExit = "code=" + code + " sig=" + sig;
            log("agent exit " + lastExit);
            restarts++;
            setTimeout(spawnAgent, 30000);
        });
    }

    if (app) {
        app.get("/healthz", function (req, res) {
            res.json({ ok: true, agent: agentAlive, restarts: restarts, uptimeS: Math.floor(process.uptime()) });
        });
        app.get("/diag", function (req, res) {
            res.json({ ok: true, agent: agentAlive, restarts: restarts, lastExit: lastExit,
                startedAt: startedAt, uuid: NEZHA_UUID ? NEZHA_UUID.slice(0, 8) + "..." : "",
                tail: tail.slice(-10) });
        });
    }
    spawnAgent();
    return { spawnAgent: spawnAgent, log: log };
};
