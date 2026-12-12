// StackBlaze nezha node — binary agent only, no loader, no proxy.
// Agent dials the panel directly over TLS (StackBlaze egress allows Go TLS).
const http = require('http');
const path = require('path');
const cp = require('child_process');
const fs = require('fs');
const os = require('os');

const PORT = process.env.PORT || 3000;
const WAKE_KEY = process.env.WAKE_KEY || 'ceshi';
const NZ_SERVER = process.env.NZ_SERVER || 'nz.zxydk1715.dpdns.org:443';
const AGENT_SECRET = process.env.AGENT_SECRET || 'BFbvpxSlBTUugp3gDzezVKkZ22BV0CeL';
const NEZHA_UUID = process.env.NEZHA_UUID || '';

const startedAt = new Date().toISOString();
let agentProc = null;
let agentPid = 0;
let agentAlive = false;
let restarts = 0;
const tail = [];

function log(line) {
  const s = `[${new Date().toISOString()}] ${line}`;
  tail.push(s);
  if (tail.length > 50) tail.shift();
  console.log(s);
}

function spawnAgent() {
  if (!NEZHA_UUID) { log('NEZHA_UUID missing, agent not started'); return; }
  const bin = path.join(process.cwd(), 'bin', 'nezha-agent');
  if (!fs.existsSync(bin)) { log('bin/nezha-agent missing'); return; }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nz-'));
  const cfg = ['server: ' + NZ_SERVER, 'client_secret: ' + AGENT_SECRET,
    'tls: true', 'uuid: ' + NEZHA_UUID, 'disable_auto_update: true',
    'disable_force_update: true', 'report_delay: 2', ''].join('\n');
  const cfgPath = path.join(dir, 'config.yml');
  fs.writeFileSync(cfgPath, cfg);
  try { fs.chmodSync(bin, 0o755); } catch (e) {}
  const p = cp.spawn(bin, ['-c', cfgPath], { stdio: ['ignore', 'pipe', 'pipe'] });
  agentProc = p; agentPid = p.pid; agentAlive = true;
  log(`agent started pid=${p.pid} server=${NZ_SERVER} uuid=${NEZHA_UUID.slice(0, 8)}...`);
  p.stdout.on('data', d => String(d).split('\n').filter(Boolean).forEach(l => log('[agent] ' + l)));
  p.stderr.on('data', d => String(d).split('\n').filter(Boolean).forEach(l => log('[agent!] ' + l)));
  p.on('error', e => log('agent spawn err: ' + e.message));
  p.on('exit', (code, sig) => {
    agentAlive = false;
    log(`agent exit code=${code} sig=${sig}`);
    restarts++;
    setTimeout(spawnAgent, 30000);
  });
}

function renderHome() {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sonezhapaas Node</title>
<style>
body{font-family:system-ui,sans-serif;max-width:640px;margin:8vh auto;padding:0 20px;color:#1f2937;background:#f8fafc}
.card{background:#fff;border:1px solid #e5e7eb;border-radius:12px;padding:24px 28px;box-shadow:0 1px 3px rgba(0,0,0,.05)}
h1{font-size:1.3rem;margin:0 0 6px}p{color:#6b7280;margin:4px 0}
.dot{display:inline-block;width:9px;height:9px;border-radius:50%;margin-right:6px}
.on{background:#10b981}.off{background:#ef4444}
code{background:#f1f5f9;padding:1px 5px;border-radius:4px;font-size:.85em}
</style></head><body><div class="card">
<h1>Sonezhapaas 云节点</h1>
<p>${agentAlive ? '<span class="dot on"></span>服务运行中' : '<span class="dot off"></span>服务待机'}</p>
<p>启动时间：${startedAt}</p>
<p>运行环境：StackBlaze FREE · 1 vCPU / 512 MiB</p>
<p style="margin-top:14px;font-size:.85rem;color:#9ca3af">API: <code>/healthz</code> <code>/diag</code> <code>/wake?key=ceshi</code></p>
</div></body></html>`;
}

const server = http.createServer((req, res) => {
  const u = req.url.split('?')[0];
  if (u === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, agent: agentAlive, uptimeS: Math.floor(process.uptime()) }));
  } else if (u === '/diag') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      uuidSet: !!NEZHA_UUID, uuidPrefix: NEZHA_UUID.slice(0, 8),
      agentAlive, agentPid, restarts, server: NZ_SERVER, startedAt, tail,
    }));
  } else if (u === '/wake') {
    const key = new URL(req.url, 'http://x').searchParams.get('key');
    if (key !== WAKE_KEY) { res.writeHead(403, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: 'bad key' })); return; }
    if (!agentAlive) { spawnAgent(); }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, agent: agentAlive, agentPid, restarts }));
  } else if (u === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(renderHome());
  } else {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('not found');
  }
});

server.listen(PORT, '0.0.0.0', () => {
  log(`web listening :${PORT}`);
  spawnAgent();
  // safety net: make sure an agent is alive every 5 min
  setInterval(() => { if (!agentAlive) { log('keepalive respawn'); spawnAgent(); } }, 300000);
});
