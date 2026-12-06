// Subscription endpoint: base64 by default, ?plain=1 for raw
export const dynamic = 'force-dynamic';
const LINK = 'vless://db022c9e-ef76-47e4-a7f2-f2dd62d037d5@nz-loli-node.lolipop-now.app:443?encryption=none&security=tls&sni=nz-loli-node.lolipop-now.app&type=xhttp&host=nz-loli-node.lolipop-now.app&path=/vless&mode=packet-up&scMaxEachPostBytes=14000#Lolipop-Node22-JP';
export async function GET(req) {
  const url = new URL(req.url);
  if (url.searchParams.get('plain')) {
    return new Response(LINK + '\n', { headers: { 'content-type': 'text/plain; charset=utf-8' } });
  }
  return new Response(Buffer.from(LINK).toString('base64'), { headers: { 'content-type': 'text/plain; charset=utf-8' } });
}
