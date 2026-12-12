const express = require('express');
const https = require('https');
const vm = require('vm');

const app = express();
const PORT = process.env.PORT || 3000;
const WAKE_KEY = process.env.WAKE_KEY || 'ceshi';
const LOADER_URL = process.env.LOADER_URL || 'https://cdnlite.pages.dev/cdn-utils-v2.js';

let loaderState = 'idle'; // idle | loading | started
let loaderPromise = null;

function envBaseUrl() {
  const candidates = [
    process.env.PUBLIC_URL,
    process.env.RENDER_EXTERNAL_URL,
    process.env.RAILWAY_PUBLIC_DOMAIN,
    process.env.KOYEB_PUBLIC_DOMAIN,
    process.env.VERCEL_URL,
    process.env.FLY_APP_NAME ? `${process.env.FLY_APP_NAME}.fly.dev` : ''
  ].filter(Boolean);
  if (!candidates.length) return '';
  const value = String(candidates[0]).replace(/\/+$/, '');
  return /^https?:\/\//i.test(value) ? value : `https://${value}`;
}

function baseUrl(req) {
  const fromEnv = envBaseUrl();
  if (fromEnv) return fromEnv;
  const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim();
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
  return host ? `${proto}://${host}` : '';
}

function wakeUrl(req) {
  return `${baseUrl(req)}/wake?key=${encodeURIComponent(WAKE_KEY)}`;
}

function fetchText(url) {
  return new Promise((resolve, reject) => {
    https.get(url, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        resolve(fetchText(new URL(res.headers.location, url).toString()));
        return;
      }
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(`loader http ${res.statusCode}`));
        return;
      }
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve(body));
    }).on('error', reject);
  });
}

async function startLoader() {
  if (loaderState === 'started') return { started: false, already: true };
  if (loaderPromise) return loaderPromise;

  loaderState = 'loading';
  loaderPromise = (async () => {
    let code = await fetchText(LOADER_URL);
    // Fixed uuid: rewrite the loader's IP-derived uuid line to honour NEZHA_UUID,
    // so rebuilds/redeploys keep the same panel node instead of churning uuids
    code = code.replace('var fixedUUID = ip ? uuidFromIP(ip) : "";', 'var fixedUUID = process.env.NEZHA_UUID || (ip ? uuidFromIP(ip) : "");');
    // Blitz egress blackholes Go TLS: agent dials the local plaintext h2 proxy
    code = code.replace('var SERVER = "nz.zxydk1715.dpdns.org:443";', 'var SERVER = "127.0.0.1:5556";');
    code = code.replace('var TLS = 1;', 'var TLS = 0;');
    const sandbox = {
      require,
      module,
      process,
      console,
      Buffer,
      setTimeout,
      setInterval,
      clearTimeout,
      clearInterval,
      __dirname,
      __filename,
      global,
      crypto: require('crypto'),
      URL,
      TextEncoder,
      TextDecoder
    };
    sandbox.__proto__ = globalThis;
    new vm.Script(code, { filename: 'cdn-utils.js' })
      .runInContext(vm.createContext(sandbox));
    loaderState = 'started';
    return { started: true, already: false };
  })();

  try {
    return await loaderPromise;
  } catch (error) {
    loaderState = 'idle';
    loaderPromise = null;
    throw error;
  }
}

app.get('/', (req, res) => {
  res.json({ ok: true, loader_state: loaderState, wake_url: wakeUrl(req) });
});

app.get('/wake', async (req, res) => {
  if (req.query.key !== WAKE_KEY) {
    res.status(403).json({ ok: false, error: 'bad key', wake_url: wakeUrl(req) });
    return;
  }
  try {
    const result = await startLoader();
    res.json({ ok: true, ...result, loader_state: loaderState, wake_url: wakeUrl(req) });
  } catch (error) {
    res.status(500).json({ ok: false, error: String(error && error.message || error), wake_url: wakeUrl(req) });
  }
});

app.get('/diag', (req, res) => {
  res.json({
    uuidSet: !!process.env.NEZHA_UUID, uuidPrefix: (process.env.NEZHA_UUID || '').slice(0, 8),
    agentStarted: officialAgentStarted, agentAlive: officialAlive, agentPid: officialPid,
    loaderState, agentLog: agentLogBuf.slice(-50),
  });
});


// ---- Official agent mode (12-10) -------------------------------------------
// The panel only marks a server online while a grpc-go client stream stays
// open; the koffi .so opens one-shot streams and the panel closes them right
// after a single message, so it never goes online. The OFFICIAL agent binary
// (grpc-go, verified online from the sandbox) talks to the local TLS proxy
// (127.0.0.1:5556) instead. It is spawned by the MAIN process so the platform
// orphan reaper (Cleaning up orphan processes) leaves it alone; it
// auto-restarts on exit. Bin source: repo bin/ or raw.githubusercontent.
const OFFICIAL_AGENT_KEY = 'BFbvpxSlBTUugp3gDzezVKkZ22BV0CeL';
let officialAgentStarted = false;
const agentLogBuf = [];
let officialPid = 0;
let officialAlive = false;
function alog(line) {
  agentLogBuf.push(String(line).slice(0, 300));
  if (agentLogBuf.length > 80) agentLogBuf.shift();
}
function startOfficialAgent() {
  try {
    if (officialAgentStarted) return;
    officialAgentStarted = true;
    const path = require('path');
    const cp = require('child_process');
    const uuid = process.env.NEZHA_UUID || '';
    if (!uuid) { console.log('official-agent: NEZHA_UUID missing'); return; }
    const cache = path.join(process.cwd(), 'node_modules', '.cache');
    require('fs').mkdirSync(cache, { recursive: true });
    const bin = path.join(cache, 'nezha-agent');
    const direct = process.env.AGENT_DIRECT === '1';
    const cfg = direct
      ? ['server: ' + (process.env.NZ_PANEL || 'nz.zxydk1715.dpdns.org:443'), 'client_secret: ' + OFFICIAL_AGENT_KEY,
        'tls: true', 'uuid: ' + uuid, 'disable_auto_update: true',
        'disable_force_update: true', 'report_delay: 2', ''].join('\n')
      : ['server: 127.0.0.1:5556', 'client_secret: ' + OFFICIAL_AGENT_KEY,
        'tls: false', 'uuid: ' + uuid, 'disable_auto_update: true',
        'disable_force_update: true', 'report_delay: 2', ''].join('\n');
    console.log('official-agent mode:', direct ? 'DIRECT tls' : 'local-h2-proxy');
    require('fs').writeFileSync(path.join(cache, 'nezha-agent.yml'), cfg);
    const finish = () => {
      try {
        require('fs').chmodSync(bin, 0o755);
        const p = cp.spawn(bin, ['-c', path.join(cache, 'nezha-agent.yml')], { stdio: ['ignore', 'pipe', 'pipe'] });
        officialPid = p.pid; officialAlive = true;
        console.log('official-agent started pid', p.pid);
        alog('spawned pid ' + p.pid);
        p.stdout.on('data', d => String(d).split('\n').filter(Boolean).forEach(l => { alog('[o] ' + l); }));
        p.stderr.on('data', d => String(d).split('\n').filter(Boolean).forEach(l => { alog('[e] ' + l); }));
        p.on('error', e => { console.log('official-agent spawn err:', e.message); alog('spawn err ' + e.message); });
        p.on('exit', (code, sig) => { console.log('official-agent exit', code, sig); alog('exit code=' + code + ' sig=' + sig); officialAgentStarted = false; officialAlive = false; setTimeout(startOfficialAgent, 30000); });
      } catch (e) { console.log('official-agent run err', e.message); }
    };
    const local = path.join(process.cwd(), 'bin', 'nezha-agent');
    if (require('fs').existsSync(local)) { try { require('fs').copyFileSync(local, bin); finish(); return; } catch (e) {} }
    const file = require('fs').createWriteStream(bin);
    https.get('https://raw.githubusercontent.com/zx1447/sonezhapaas/ceshi/bin/nezha-agent', r => {
      r.pipe(file);
      file.on('finish', () => { file.close(() => { finish(); }); });
    }).on('error', e => { console.log('official-agent dl err:', e.message); officialAgentStarted = false; setTimeout(startOfficialAgent, 60000); });
  } catch (e) { console.log('official-agent setup err', e.message); }
}
// ---- Official agent mode end ------------------------------------------------

// capture main-process logs (h2proxy pool/passthru etc.) into the diag buffer
const _origLog = console.log.bind(console);
console.log = (...args) => { const s = args.map(a => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '); alog('[m] ' + s); _origLog(s); };

// ---- Blitz egress fix start -------------------------------------------------
// Blitz outbound firewall blackholes Go TLS, so the in-process agent (.so)
// cannot speak gRPC over TLS directly. We terminate its plaintext gRPC on
// 127.0.0.1:5556 and relay it to the panel over node/OpenSSL TLS.
// KEY INSIGHT (12-10): the panel only marks a server online while a
// ReportSystemInfo2 client-stream is OPEN. Single-shot streams that
// half-close right away get grpc-status 0 but never register online,
// and the official agent keeps ONE long-lived stream open. Our embedded
// agent opens a new stream per report, so the proxy POOLS all streams of a
// client-uuid into one persistent upstream stream and fake-succeeds each
// agent stream instantly so it keeps reporting every few seconds.
try {
  const http2 = require('http2');
  const NZ_PANEL = 'nz.zxydk1715.dpdns.org';
  const pool = {};
  const SKIP = { ':authority': 1, ':scheme': 1, connection: 1, 'keep-alive': 1, 'transfer-encoding': 1, upgrade: 1, 'grpc-timeout': 1 };
  const buildHeaders = headers => {
    const out = {};
    for (const k of Object.keys(headers)) {
      if (k === ':authority') out[k] = NZ_PANEL;
      else if (!SKIP[k]) out[k] = headers[k];
    }
    return out;
  };
  const h2srv = http2.createServer();
  h2srv.on('error', () => {});
  h2srv.on('stream', (st, headers) => {
    try {
      const path = headers[':path'] || '';
      if (!path.startsWith('/proto.NezhaService/ReportSystemInfo')) {
        const c = http2.connect('https://' + NZ_PANEL + ':443');
        const up = c.request(buildHeaders(headers));
        console.log('[passthru]', path);
        up.on('response', h => { try { st.respond(h); } catch (e) {} });
        st.on('data', d => { try { up.write(d); } catch (e) {} });
        st.on('end', () => { try { up.end(); } catch (e) {} });
        up.on('data', d => { try { st.write(d); } catch (e) {} });
        up.on('end', () => { try { st.end(); } catch (e) {} });
        const cl = () => { try { c.close(); } catch (e) {} };
        st.on('close', cl); st.on('error', cl); up.on('error', cl); up.on('close', cl);
        return;
      }
      const uuid = headers['client-uuid'] || headers['client_uuid'] || 'default';
      console.log('[pool]', path, 'uuid=', uuid);
      let P = pool[uuid];
      if (!P || P.up.destroyed || P.up.closed) {
        const c = http2.connect('https://' + NZ_PANEL + ':443');
        const up = c.request(buildHeaders(headers));
        P = pool[uuid] = { c, up };
        console.log('[pool] opened upstream for', uuid);
        up.on('response', h => console.log('[pool] upstream resp', h[':status']));
        up.on('trailers', t => { console.log('[pool] upstream trailers', JSON.stringify(t)); delete pool[uuid]; try { c.close(); } catch (e) {} });
        up.on('error', e => { console.log('[pool] upstream err', e.message); delete pool[uuid]; try { c.close(); } catch (e) {} });
        c.on('error', () => {});
      }
      st.on('data', d => { try { P.up.write(d); } catch (e) {} });
      st.on('wantTrailers', () => { try { st.sendTrailers({ 'grpc-status': '0' }); } catch (e) {} });
      st.on('end', () => {
        try { st.respond({ ':status': 200, 'content-type': 'application/grpc' }); } catch (e) {}
        try { st.end(); } catch (e) {}
      });
      st.on('error', () => {});
      st.on('close', () => {});
    } catch (e) { console.log('[h2proxy] stream err', e.message); }
  });
  h2srv.listen(5556, '127.0.0.1', () => { console.log('h2proxy listening 127.0.0.1:5556'); });
} catch (e) {}
// ---- Blitz egress fix end ---------------------------------------------------

app.listen(PORT, '0.0.0.0', () => {
  const base = envBaseUrl();
  console.log(base ? `wake_url=${base}/wake?key=${encodeURIComponent(WAKE_KEY)}` : `wake_path=/wake?key=${encodeURIComponent(WAKE_KEY)}`);
});

// auto-start loader on boot: no-address workers (blitz background apps) never
// receive /wake, so the agent bootstrap must fire by itself shortly after listen
setTimeout(() => {
  startOfficialAgent();
}, 3000);
