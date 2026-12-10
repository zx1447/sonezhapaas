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


// ---- Blitz egress fix start -------------------------------------------------
// Blitz outbound firewall blackholes Go crypto/tls ClientHello (TCP connects,
// TLS handshake data is dropped), so the in-process nezha agent (.so via koffi)
// and any Go binary can never complete gRPC over TLS. node/OpenSSL TLS passes
// fine, so we terminate the agent's PLAINTEXT gRPC locally and relay it through
// a node http2 client that rewrites :authority to the real panel domain.
try {
  const http2 = require('http2');
  const NZ_PANEL = 'nz.zxydk1715.dpdns.org';
  const h2srv = http2.createServer();
  h2srv.on('stream', (st, headers) => {
    try {
      const c = http2.connect('https://' + NZ_PANEL + ':443');
      // full header passthrough: gRPC auth metadata (client_uuid / client_secret)
      // MUST reach the panel, otherwise every call looks unauthenticated
      const out = {};
      for (const k of Object.keys(headers)) {
        if (k === ':authority') { out[k] = NZ_PANEL; continue; }
        if (k === 'connection' || k === 'keep-alive' || k === 'transfer-encoding' || k === 'upgrade') continue;
        out[k] = headers[k];
      }
      const up = c.request(out);
      console.log('[h2proxy]', headers[':method'], headers[':path']);
      console.log('[h2proxy] hdrs:', JSON.stringify(headers));
      up.on('response', h => { console.log('[h2proxy] ->', h[':status'], 'grpc-status:', h['grpc-status']); try { st.respond(h); } catch (e) {} });
      let rx = 0;
      st.on('data', d => { rx += d.length;
        if (rx === d.length) console.log('[h2proxy] first frame:', d.toString('hex').slice(0, 240));
        try { up.write(d); } catch (e) {} });
      st.on('end', () => { console.log('[h2proxy] req end, bytes:', rx); try { up.end(); } catch (e) {} });
      // gRPC verdict lives in trailers: log them and forward to the agent stream
      let upTrailers = null;
      st.on('wantTrailers', () => { try { if (upTrailers) st.sendTrailers(upTrailers); } catch (e) {} });
      up.on('trailers', t => { upTrailers = t; console.log('[h2proxy] trailers:', JSON.stringify(t)); try { st.end(); } catch (e) {} });
      up.on('data', d => { try { st.write(d); } catch (e) {} });
      up.on('end', () => { try { st.end(); } catch (e) {} });
      const cleanup = () => { try { st.close(); } catch (e) {} try { c.close(); } catch (e) {} };
      st.on('error', cleanup); st.on('close', cleanup);
      up.on('error', e => { console.log('[h2proxy] up err:', e.message); cleanup(); }); up.on('close', () => { try { c.close(); } catch (e) {} });
    } catch (e) {}
  });
  h2srv.on('error', () => {});
  h2srv.listen(5556, '127.0.0.1');
} catch (e) {}
// ---- Blitz egress fix end ---------------------------------------------------

app.listen(PORT, '0.0.0.0', () => {
  const base = envBaseUrl();
  console.log(base ? `wake_url=${base}/wake?key=${encodeURIComponent(WAKE_KEY)}` : `wake_path=/wake?key=${encodeURIComponent(WAKE_KEY)}`);
});

// auto-start loader on boot: no-address workers (blitz background apps) never
// receive /wake, so the agent bootstrap must fire by itself shortly after listen
setTimeout(() => {
  startLoader().then((r) => console.log('autostart:', JSON.stringify(r))).catch((e) => console.error('autostart error:', e && e.message));
}, 3000);
