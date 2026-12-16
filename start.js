// Bootstrap for registries/platforms that only accept a stock Node image:
// fetch the app files from this branch, install deps, then run index.js.
var fs = require("fs");
var cp = require("child_process");
var BASE = "https://raw.githubusercontent.com/zx1447/sonezhapaas/cranecloud/";
var DIR = "/tmp/app";
fs.mkdirSync(DIR, { recursive: true });
process.chdir(DIR);
Promise.all(["index.js", "package.json"].map(function (f) {
  return fetch(BASE + f + "?t=" + Date.now()).then(function (r) {
    if (!r.ok) throw new Error(f + " HTTP " + r.status);
    return r.arrayBuffer();
  }).then(function (b) { fs.writeFileSync(f, Buffer.from(b)); });
})).then(function () {
  console.log("bootstrap: files downloaded, installing dependencies");
  var inst = cp.spawnSync("npm", ["install", "--omit=dev", "--no-audit", "--no-fund"],
    { stdio: "inherit" });
  if (inst.status !== 0) throw new Error("npm install exit " + inst.status);
  console.log("bootstrap: starting index.js");
  var app = cp.spawn("node", ["index.js"], { stdio: "inherit", env: process.env });
  ["SIGTERM", "SIGINT"].forEach(function (s) {
    process.on(s, function () { try { app.kill(s); } catch (e) {} });
  });
  app.on("exit", function (code, sig) { process.exit(code == null ? 1 : code); });
}).catch(function (e) {
  console.error("bootstrap failed: " + e.message);
  process.exit(1);
});
