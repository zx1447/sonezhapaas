// Streaming echo: proves request->response body streaming (xhttp-style transport feasibility)
export const dynamic = 'force-dynamic';
export async function POST(req) {
  const reader = req.body.getReader();
  const stream = new ReadableStream({
    async pull(ctrl) {
      const { done, value } = await reader.read();
      if (done) { ctrl.close(); return; }
      ctrl.enqueue(value);
    },
  });
  return new Response(stream, { headers: { 'content-type': 'application/octet-stream' } });
}
