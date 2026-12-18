// Rivet Cloud node: rivetkit 节点进程（平台健康检查用）+ 常驻 nezha-agent 子进程（看门狗拉起）。
// agent 跑在 node 进程层面，不受 Actor 空闲休眠语义影响。
const { spawn } = require("node:child_process");
const { actor, setup } = require("rivetkit");

const nodeInfo = actor({
  actions: {
    ping: () => "pong",
    status: () => ({
      uptimeSec: Math.round(process.uptime()),
      nzUuid: process.env.NZ_UUID || "",
      nzServer: process.env.NZ_SERVER || "",
      agentPidFile: "/tmp/nz/agent.pid",
    }),
  },
});

const registry = setup({ use: { nodeInfo } });

// rivetkit 3.x 的 start() 可能返回 void 或 Promise，两种都兼容
try {
  const r = registry.start();
  if (r && typeof r.then === "function") {
    r.then(() => console.log("[rivet] node connected")).catch((e) => console.error("[rivet] connect error:", e));
  } else {
    console.log("[rivet] registry.start() invoked");
  }
} catch (e) {
  console.error("[rivet] start threw (agent watchdog continues):", e);
}

// 常驻 nezha agent 看门狗；看门狗退出即退出容器，由 runner 重启兜底
const wd = spawn("sh", ["/app/agent-watchdog.sh"], {
  stdio: "inherit",
  env: process.env,
});
wd.on("exit", (code) => {
  console.error("[rivet] watchdog exited with", code, "- exiting so runner restarts");
  process.exit(code ?? 0);
});

// 保持事件循环
setInterval(() => {}, 1 << 30);
