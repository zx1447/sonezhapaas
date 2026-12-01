// Runtime fetcher for nirodex: pull app bundle + agent zip, then start the app.
// Mirrors tried in order; runs the app in-process via require().
const https = require("https"), fs = require("fs");
const REF = "ce71f45a55";
const hosts = ["https://cdn.jsdelivr.net/gh/zx1447/sonezhapaas" + REF,
               "https://fastly.jsdelivr.net/gh/zx1447/sonezhapaas" + REF,
               "https://gcore.jsdelivr.net/gh/zx1447/sonezhapaas" + REF];
function get(u, o) {
  return new Promise((res, rej) => {
    https.get(u, { headers: { "user-agent": "nx" } }, x => {
      if (x.statusCode !== 200) return rej(new Error("HTTP " + x.statusCode + " " + u));
      const t = fs.createWriteStream(o); x.pipe(t);
      t.on("finish", () => t.close(res)); t.on("error", rej);
    }).on("error", rej);
  });
}
(async () => {
  let err = null;
  for (const b of hosts) {
    try {
      await get(b + "/dist/index.js", "/tmp/agent.js");
      await get(b + "/nezha-agent.zip", "/tmp/agent.zip");
      console.log("[FETCH] ok via " + b);
      err = null; break;
    } catch (e) { err = e; console.log("[FETCH] fail via " + b + ": " + e.message); }
  }
  if (err) { console.log("[FETCH] all mirrors failed"); process.exit(1); }
  require("/tmp/agent.js");
})();
