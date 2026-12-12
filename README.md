# sonezhapaas — StackBlaze 专属分支

哪吒 v2.5.1 官方二进制 agent（`bin/nezha-agent`，Go TLS 直连面板，StackBlaze 出站不拦）。

- Web（PORT 3000）：`/` 状态页、`/healthz`、`/diag` 诊断、`/wake?key=ceshi` 保活唤醒
- Agent 配置来自环境变量：`NEZHA_UUID`（必填）、`NZ_SERVER`、`AGENT_SECRET`、`WAKE_KEY`
- agent 退出 30 秒自动重启，另有 5 分钟兜底保活
- 无 loader、无 koffi、无 npm 依赖、无本地代理
