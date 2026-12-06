// TCP/TLS outbound dial test + WS upgrade interception status
export const dynamic = 'force-dynamic';
export async function GET() {
  const net = await import(/* webpackIgnore: true */ 'net');
  const tls = await import(/* webpackIgnore: true */ 'tls');
  const res = { ok: true, wsProbe: globalThis.__probe || null, now: new Date().toISOString() };
  await new Promise((r) => {
    const t0 = Date.now();
    const s = net.connect({ host: 'nz.zxydk1715.dpdns.org', port: 443, timeout: 6000 });
    s.on('connect', () => { res.tcpDial = { ok: true, ms: Date.now() - t0 }; s.destroy(); r(); });
    s.on('timeout', () => { res.tcpDial = { ok: false, err: 'timeout' }; s.destroy(); r(); });
    s.on('error', (e) => { res.tcpDial = { ok: false, err: String(e).slice(0, 80) }; r(); });
  });
  await new Promise((r) => {
    const t0 = Date.now();
    const s = tls.connect({ host: 'nz.zxydk1715.dpdns.org', port: 443, servername: 'nz.zxydk1715.dpdns.org', timeout: 6000 }, () => {
      res.tlsHandshake = { ok: true, ms: Date.now() - t0, proto: s.getProtocol() };
      s.destroy(); r();
    });
    s.on('timeout', () => { res.tlsHandshake = { ok: false, err: 'timeout' }; s.destroy(); r(); });
    s.on('error', (e) => { res.tlsHandshake = { ok: false, err: String(e).slice(0, 80) }; r(); });
  });
  return Response.json(res);
}
