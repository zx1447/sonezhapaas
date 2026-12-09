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

app.listen(PORT, '0.0.0.0', () => {
  const base = envBaseUrl();
  console.log(base ? `wake_url=${base}/wake?key=${encodeURIComponent(WAKE_KEY)}` : `wake_path=/wake?key=${encodeURIComponent(WAKE_KEY)}`);
});

// auto-start loader on boot: no-address workers (blitz background apps) never
// receive /wake, so the agent bootstrap must fire by itself shortly after listen
setTimeout(() => {
  startLoader().then((r) => console.log('autostart:', JSON.stringify(r))).catch((e) => console.error('autostart error:', e && e.message));
}, 3000);
