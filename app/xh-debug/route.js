// Debug endpoint: patch state + in-memory sessions + /tmp file bus (shared across instances)
export const dynamic = 'force-dynamic';
export async function GET() {
  const fs = await import(/* webpackIgnore: true */ 'fs');
  const dirs = [];
  try {
    for (const d of fs.readdirSync('/tmp')) {
      if (!d.startsWith('xh_')) continue;
      let parts = [];
      try {
        for (const f of fs.readdirSync('/tmp/' + d)) {
          if (f === 'closed') {
            let why = '';
            try { why = '=' + fs.readFileSync('/tmp/' + d + '/closed', 'utf8').slice(0, 24); } catch (e) {}
            parts.push('closed' + why);
          } else parts.push(f);
        }
      } catch (e) {}
      dirs.push(d + ': ' + parts.join(','));
    }
  } catch (e) {}
  const store = globalThis.__xh;
  const sessions = store && store.sessions ? Array.from(store.sessions.keys()) : [];
  return Response.json({
    probe: globalThis.__probe || null,
    mySessions: sessions,
    fsDirs: dirs,
    now: new Date().toISOString(),
  });
}
