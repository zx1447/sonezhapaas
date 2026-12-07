// Lolipop node: VLESS-XHTTP (packet-up) with a shared-/tmp file bus.
// Platform runs multiple instances behind CloudFront sharing /tmp:
//   - download GET (held open) lands on instance A, which owns the session
//   - upload POSTs land on ANY instance, dropping chunks into
//     /tmp/xh_{sid}/up_{seq}.bin (atomic rename)
//   - A polls the bus (35ms) in seq order, parses VLESS, dials, pipes target -> response
export async function register() {
  const http = process.getBuiltinModule('http');
  const crypto = process.getBuiltinModule('crypto');
  const net = process.getBuiltinModule('net');
  const tls = process.getBuiltinModule('tls');
  const fs = process.getBuiltinModule('fs');

  const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
  const UUID_HEX = 'db022c9eef7647e4a7f2f2dd62d037d5';
  const IDLE_MS = 15 * 60 * 1000;
  const POLL_MS = 35;
  globalThis.__probe = { upgrades: 0, handshakes: 0, xh: 0, sessions: 0, lastUrl: '' };

  if (!globalThis.__xh) globalThis.__xh = { sessions: new Map() };
  const store = globalThis.__xh;

  function kill(s, why) {
    if (s.closed) return;
    s.closed = true;
    globalThis.__probe.killWhy = why || 'unknown';
    if (s.timer) clearInterval(s.timer);
    try { s.target && s.target.destroy(); } catch (e) {}
    try { s.res && s.res.end(); } catch (e) {}
    try { fs.writeFileSync(s.dir + '/closed', why || '1'); } catch (e) {}
    setTimeout(() => { try { fs.rmSync(s.dir, { recursive: true, force: true }); } catch (e) {} }, 8000);
    store.sessions.delete(s.id);
    globalThis.__probe.sessions = store.sessions.size;
  }

  function reapFs() {
    try {
      for (const d of fs.readdirSync('/tmp')) {
        if (!d.startsWith('xh_')) continue;
        const st = fs.statSync('/tmp/' + d);
        if (Date.now() - st.mtimeMs > IDLE_MS) fs.rmSync('/tmp/' + d, { recursive: true, force: true });
      }
    } catch (e) {}
  }

  async function parseAndDial(s) {
    let head;
    for (;;) {
      head = Buffer.concat(s.buf);
      if (head.length >= 22 && head.length >= 22 + head[17] + 1) {
        const optLen = head[17];
        if (head.length >= 22 + optLen) {
          const atype = head[21 + optLen];
          const need = atype === 1 ? 4 : atype === 2 ? 1 + head[22 + optLen] : atype === 3 ? 16 : -1;
          if (need < 0) { kill(s, 'badAtype'); return; }
          if (head.length >= 22 + optLen + need) break;
        }
      }
      if (s.closed) return;
      if (Date.now() - s.touched > 30000) { kill(s, 'parseTimeout'); return; }
      await new Promise((r) => setTimeout(r, POLL_MS));
    }
    const ver = head[0], uuid = head.slice(1, 17).toString('hex');
    if (ver !== 0 || uuid !== UUID_HEX) { kill(s, 'badUuid'); return; }
    const optLen = head[17];
    const cmd = head[18 + optLen];
    const port = head.readUInt16BE(19 + optLen);
    const atype = head[21 + optLen];
    let off = 22 + optLen, host;
    if (atype === 1) { host = head.slice(off, off + 4).join('.'); off += 4; }
    else if (atype === 2) { const dl = head[off]; host = head.slice(off + 1, off + 1 + dl).toString(); off += 1 + dl; }
    else { const h = []; for (let i = 0; i < 16; i += 2) h.push(head.slice(off + i, off + i + 2).toString('hex')); host = h.join(':'); off += 16; }
    if (cmd !== 1) { kill(s, 'cmdNotTcp'); return; }
    const rest = [];
    let used = off;
    for (const b of s.buf) {
      if (used >= b.length) { used -= b.length; continue; }
      rest.push(b.subarray(used)); used = 0;
    }
    s.buf = rest;
    globalThis.__probe.lastDial = host + ':' + port;
    // VLESS is a transparent TCP tunnel: the CLIENT does TLS to the target
    // itself, so we always dial raw TCP and pipe bytes both ways.
    const dial = net.connect({ host, port, timeout: 10000 }, () => dlWrite(s, Buffer.from([0, 0])));
    s.target = dial;
    globalThis.__probe.tlsStage = 'created';
    const ct = setTimeout(() => { if (s.target === dial && !s.closed) kill(s, 'dialTimeout12s'); }, 12000);
    dial.on('connect', () => { clearTimeout(ct); globalThis.__probe.tlsStage = 'tcpConnected'; });
    dial.on('secureConnect', () => { globalThis.__probe.tlsStage = 'secure'; });
    dial.on('data', (d) => dlWrite(s, d));
    dial.on('end', () => {});
    dial.on('error', (e) => { clearTimeout(ct); globalThis.__probe.dialErr = String(e).slice(0, 120); kill(s, 'dialErr:' + String(e).slice(0, 60)); });
    dial.on('close', (hadErr) => { clearTimeout(ct); globalThis.__probe.tlsStage += ':closed(hadErr=' + hadErr + ')'; kill(s, 'dialClose hadErr=' + hadErr); });
    dial.setTimeout(300000, () => kill(s));
    drain(s);
  }

  function drain(s) {
    if (!s.target || s.target.destroyed) return;
    while (s.buf.length) {
      const item = s.buf.shift();
      try { s.target.write(item); } catch (e) { kill(s, 'targetWriteErr'); return; }
    }
  }

  function dlWrite(s, d) {
    try { s.res.write(d); if (s.res.flush) s.res.flush(); } catch (e) { kill(s, 'dlWriteErr'); }
  }

  function ownSession(sid) {
    let s = store.sessions.get(sid);
    if (s) return s;
    s = { id: sid, touched: Date.now(), closed: false, parsed: false,
      target: null, res: null, buf: [], next: 0, dir: '/tmp/xh_' + sid, polled: 0, got: 0 };
    try { fs.mkdirSync(s.dir, { recursive: true }); fs.writeFileSync(s.dir + '/open', '1'); } catch (e) { globalThis.__probe.sessionErr = String(e).slice(0, 120); }
    store.sessions.set(sid, s);
    globalThis.__probe.sessions = store.sessions.size;
    s.timer = setInterval(() => {
      s.touched = Date.now();
      s.polled++;
      try {
        if (fs.existsSync(s.dir + '/closed')) { kill(s, 'closedFile'); return; }
        for (;;) {
          const f = s.dir + '/up_' + s.next + '.bin';
          if (!fs.existsSync(f)) break;
          s.buf.push(fs.readFileSync(f));
          try { fs.unlinkSync(f); } catch (e) {}
          s.next++; s.got++;
        }
      } catch (e) { return; }
      if (!s.parsed && s.buf.length) { s.parsed = true; parseAndDial(s); }
      drain(s);
    }, POLL_MS);
    return s;
  }

  function handleXhttp(req, res) {
    globalThis.__probe.xh += 1;
    globalThis.__probe.lastUrl = req.method + ' ' + req.url.slice(0, 60);
    reapFs();

    // stream-one (path /s1): single duplex POST per session - request body = upstream,
    // response body = downstream. The edge swallows held-open GET downstreams but
    // forwards POST response streams fine, so the whole session rides one POST.
    // The client puts its session id elsewhere, so we mint one per request.
    if (req.url.startsWith('/s1') && req.method === 'POST') {
      globalThis.__probe.lastUrl = 'S1 ' + req.url.slice(0, 44);
      const s = ownSession('s1' + crypto.randomBytes(9).toString('hex'));
      s.res = res;
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Cache-Control': 'no-store',
        'X-Accel-Buffering': 'no',
        'Access-Control-Allow-Origin': '*',
      });
      if (res.flushHeaders) res.flushHeaders();
      req.on('data', (d) => {
        s.buf.push(d);
        if (!s.target && !s.parsed && s.buf.length) { s.parsed = true; parseAndDial(s); }
      });
      req.on('error', () => kill(s, 's1reqErr'));
      // req 'close' fires when the request MESSAGE completes (HTTP/2 half-close / finite body),
      // NOT when the client disconnects. xray stream-one half-closes its upload after the
      // first packets and keeps reading the download, so killing here murdered live sessions
      // (dial destroyed mid-connect -> empty response -> client timeout). Session lifetime is
      // owned by the response stream (res 'close' = client really gone) + dial/idle guards.
      req.on('close', () => { s.uploadDone = true; });
      res.on('close', () => kill(s, 's1resClose'));
      return true;
    }

    const m = req.url.match(/^\/vless\/([a-zA-Z0-9-]*)(?:\/(\d+))?/);
    if (!m) return false;
    const sessionId = m[1] || 's' + crypto.randomBytes(9).toString('hex');
    const seqStr = m[2] || '';

    if (req.method === 'OPTIONS') {
      res.writeHead(200, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': '*' });
      res.end();
      return true;
    }

    if (req.method === 'GET' && seqStr === '') {
      const s = ownSession(sessionId);
      if (s.res) { try { s.res.end(); } catch (e) {} }
      s.res = res;
      s.touched = Date.now();
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-store',
        'X-Accel-Buffering': 'no',
        'Access-Control-Allow-Origin': '*',
        'X-Loli-Gen': '19',
      });
      if (res.flushHeaders) res.flushHeaders();
      req.on('error', () => {});
      req.on('close', () => { if (s.res === res) kill(s, 'reqClose'); });
      res.on('close', () => { if (s.res === res) kill(s, 'resClose'); });
      if (!s.parsed && s.buf.length) { s.parsed = true; parseAndDial(s); }
      return true;
    }
    if (req.method === 'GET') { res.writeHead(200, { 'Cache-Control': 'no-store' }); res.end(); return true; }

    if (seqStr === '') {
      // stream-up: the edge only forwards chunked request bodies intact, so
      // Xray clients send one endless chunked POST. Each 'data' chunk becomes
      // its own up_{n}.bin on the shared bus, in connection order (nseq).
      const dir = '/tmp/xh_' + sessionId;
      try { fs.mkdirSync(dir, { recursive: true }); } catch (e) {}
      res.writeHead(200, { 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no', 'Access-Control-Allow-Origin': '*' });
      if (res.flushHeaders) res.flushHeaders();
      req.on('data', (d) => {
        try {
          let seq = 0;
          try { seq = parseInt(fs.readFileSync(dir + '/nseq', 'utf8'), 10) || 0; } catch (e) {}
          fs.writeFileSync(dir + '/up_' + seq + '.part', d);
          fs.renameSync(dir + '/up_' + seq + '.part', dir + '/up_' + seq + '.bin');
          fs.writeFileSync(dir + '/nseq', String(seq + 1));
          globalThis.__probe.lastUp = sessionId.slice(0, 10) + ' seq' + seq + ' ' + d.length + 'B';
        } catch (e) { globalThis.__probe.upErr = String(e).slice(0, 120); }
      });
      req.on('end', () => { try { res.end(); } catch (e) {} });
      req.on('error', () => { try { res.end(); } catch (e) {} });
      return true;
    }

    const chunks = [];
    req.on('data', (d) => chunks.push(d));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const dir = '/tmp/xh_' + sessionId;
      try {
        fs.mkdirSync(dir, { recursive: true });
        let seq;
        if (seqStr === '') { // stream-one tolerated: self-incrementing seq
          seq = parseInt(fs.readFileSync(dir + '/nseq', 'utf8') || '0', 10);
          fs.writeFileSync(dir + '/nseq', String(seq + 1));
        } else {
          seq = parseInt(seqStr, 10);
        }
        if (body.length > (seqStr === '' ? 60000 : 16000)) { res.writeHead(400); res.end(); return; }
        const f = dir + '/up_' + seq + '.bin';
        if (!fs.existsSync(f)) {
          fs.writeFileSync(f + '.part', body);
          fs.renameSync(f + '.part', f);
        }
        globalThis.__probe.lastUp = sessionId + ' seq' + seq + ' ' + body.length + 'B';
      } catch (e) {
        globalThis.__probe.upErr = String(e).slice(0, 120);
        res.writeHead(500); res.end(); return;
      }
      res.writeHead(200, { 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' });
      res.end();
    });
    req.on('error', () => res.end());
    return true;
  }

  function handleXhDebug(res) {
    const sess = [];
    for (const s of store.sessions.values()) {
      let files = [];
      try { files = fs.readdirSync(s.dir); } catch (e) {}
      sess.push({ id: s.id.slice(0, 12), next: s.next, got: s.got, polled: s.polled,
        parsed: s.parsed, hasRes: !!s.res, hasTarget: !!s.target, closed: s.closed, files });
    }
    let fsDirs = [];
    try { fsDirs = fs.readdirSync('/tmp').filter(d => d.startsWith('xh_')).map(d => {
      let f = []; try { f = fs.readdirSync('/tmp/' + d); } catch (e) {}
      return d.slice(0, 16) + ': ' + f.join(',');
    }); } catch (e) {}
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ probe: globalThis.__probe, mySessions: sess, fsDirs, now: new Date().toISOString() }));
    return true;
  }

  function handleWsTest(req, sock) {
    const key = req.headers['sec-websocket-key'];
    if (!key) { sock.write('HTTP/1.1 400\r\n\r\n'); sock.destroy(); return true; }
    globalThis.__probe.handshakes += 1;
    const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
    sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    let buf = Buffer.alloc(0);
    sock.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        if (buf.length < 2) return;
        const op = buf[0] & 0x0f, masked = (buf[1] & 0x80) !== 0;
        let len = buf[1] & 0x7f, off = 2;
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
        else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
        let mask = null;
        if (masked) { if (buf.length < off + 4) return; mask = buf.subarray(off, off + 4); off += 4; }
        if (buf.length < off + len) return;
        const p = Buffer.from(buf.subarray(off, off + len)); buf = buf.subarray(off + len);
        if (mask) for (let i = 0; i < p.length; i++) p[i] ^= mask[i % 4];
        if (op === 8) { try { sock.end(Buffer.from([0x88, 0x00])); } catch (e) {} return; }
        if (op === 9) { try { sock.write(Buffer.concat([Buffer.from([0x8a, p.length]), p])); } catch (e) {} continue; }
        if (op === 1 || op === 2) {
          const h = p.length < 126 ? Buffer.from([0x80 | op, p.length]) : Buffer.concat([Buffer.from([0x80 | op, 126]), (() => { const b = Buffer.alloc(2); b.writeUInt16BE(p.length); return b; })()]);
          try { sock.write(Buffer.concat([h, p])); } catch (e) {}
        }
      }
    });
    sock.on('error', () => {});
    return true;
  }

  function patch(proto) {
    if (!proto || proto.__loliPatched) return;
    proto.__loliPatched = true;
    const origEmit = proto.emit;
    proto.emit = function (event, ...args) {
      try {
        if (event === 'request') {
          const req = args[0], res = args[1];
          const url = (req && req.url) || '';
          if (url.startsWith('/xh-debug')) return handleXhDebug(res);
          if (url.startsWith('/s1-echo')) {
            // edge buffering probe: 5 chunks, 600ms apart -> TTFB ~0.6s = streaming, TTFB ~3s = buffered
            res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no', 'Access-Control-Allow-Origin': '*' });
            let i = 0;
            const t = setInterval(() => {
              i++;
              try { res.write('CHUNK' + i + '-' + 'x'.repeat(8192) + '\n'); } catch (e) { clearInterval(t); return; }
              if (i >= 5) { clearInterval(t); res.end(); }
            }, 600);
            return true;
          }
          if (url.startsWith('/sub')) {
            const HOST = 'nz-loli-node.lolipop-now.app';
            const UUID = 'db022c9e-ef76-47e4-a7f2-f2dd62d037d5';
            const link = 'vless://' + UUID + '@' + HOST + ':443?encryption=none&security=tls&sni=' + HOST + '&type=xhttp&host=' + HOST + '&path=/s1&mode=stream-one#Lolipop-Node22-JP';
            const out = url.includes('plain=1') ? link : Buffer.from(link).toString('base64');
            res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end(out);
            return true;
          }
          if (url.startsWith('/vless') || url.startsWith('/s1/')) { if (handleXhttp(req, res)) return true; }
        } else if (event === 'upgrade') {
          globalThis.__probe.upgrades += 1;
          const req = args[0], sock = args[1];
          const url = (req && req.url) || '';
          if (url.startsWith('/ws-test')) return handleWsTest(req, sock);
        }
      } catch (e) { globalThis.__probe.patchErr = String(e).slice(0, 150); }
      return origEmit.call(this, event, ...args);
    };
  }
  patch(http.Server.prototype);
  globalThis.__probe.patched = true;
}
