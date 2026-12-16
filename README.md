# sonezhapaas · cranecloud node

Journaling-app facade (InkWell) + built-in VLESS-WS proxy node + optional
Nezha agent supervisor. Built for CraneCloud (app.cranecloud.io); runs on any Node >= 16 box
that exposes one HTTP port behind a TLS ingress.

Identity is fixed in the branch (see `.env.example`); redeploys keep the
same UUID / WS path. `bin/nezha-agent` is a static x86-64 binary; the
probe only starts when `NEZHA_UUID` + `AGENT_SECRET` are injected.

```bash
node index.js        # listens on PORT (default 8080)
```

Endpoints: `/` journal facade · `/panel` node panel · `/api/v2/ws/<hex>` WS
ingress · `/sub/<hex>` subscription · `/healthz` `/diag` probe status.
