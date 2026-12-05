// Runtime probe: persistence counter + env facts (dynamic, no cache)
const t0 = Date.now();
let hits = 0;
export const dynamic = 'force-dynamic';
export async function GET() {
  hits += 1;
  const os = await import('os');
  return Response.json({
    ok: true,
    hits,
    pid: process.pid,
    uptimeS: Math.round((Date.now() - t0) / 1000),
    procUptimeS: Math.round(os.uptime()),
    node: process.version,
    env: { PORT: process.env.PORT || null, HOSTNAME: process.env.HOSTNAME || null,
      NODE_ENV: process.env.NODE_ENV || null, NEXT_RUNTIME: process.env.NEXT_RUNTIME || null },
    mem: process.memoryUsage().rss,
    spawnOk: (typeof process.reallyExit === 'function') ? 'yes' : 'no',
    now: new Date().toISOString(),
  });
}
