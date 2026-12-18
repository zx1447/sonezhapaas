#!/bin/sh
# nezha-agent 看门狗：从环境变量生成配置，agent 崩溃 5 秒后自动拉起
echo "[wd] start $(date -u '+%Y-%m-%dT%H:%M:%SZ') arch=$(uname -m)"

BIN=/app/bin/nezha-agent

# 二进制构建期已内置；缺失时按架构现场下载（重试 5 次）
if [ ! -x "$BIN" ]; then
  case "$(uname -m)" in
    aarch64|arm64) A=arm64 ;;
    *) A=amd64 ;;
  esac
  mkdir -p /app/bin
  for i in 1 2 3 4 5; do
    echo "[wd] download attempt $i"
    if curl -fsSL -o /tmp/agent.zip "https://github.com/nezhahq/agent/releases/download/v2.3.0/nezha-agent_linux_${A}.zip"; then
      unzip -o /tmp/agent.zip -d /app/bin >/dev/null && chmod +x "$BIN" && break
    fi
    sleep 10
  done
fi
[ -x "$BIN" ] || { echo "[wd] FATAL: no agent binary"; exit 1; }
"$BIN" -v || true

# 校验必需环境变量
[ -n "$NZ_CLIENT_SECRET" ] || { echo "[wd] FATAL: NZ_CLIENT_SECRET empty"; exit 1; }
[ -n "$NZ_UUID" ] || { echo "[wd] FATAL: NZ_UUID empty"; exit 1; }

mkdir -p /tmp/nz
cat > /tmp/nz/config.yml <<EOF
server: ${NZ_SERVER:-nz.zxydk1715.dpdns.org:443}
client_secret: ${NZ_CLIENT_SECRET}
tls: ${NZ_TLS:-true}
uuid: ${NZ_UUID}
disable_auto_update: true
disable_force_update: false
disable_command_execute: false
skip_connection_count: false
debug: false
disable_send_query: false
gpu: false
report_delay: 3
EOF
echo "[wd] config ready (uuid=${NZ_UUID}, server=${NZ_SERVER:-nz.zxydk1715.dpdns.org:443}), launching agent"

i=0
while true; do
  i=$((i + 1))
  echo "[wd] loop $i $(date -u '+%Y-%m-%dT%H:%M:%SZ') launching agent"
  "$BIN" -c /tmp/nz/config.yml &
  AGENT_PID=$!
  echo "$AGENT_PID" > /tmp/nz/agent.pid
  wait "$AGENT_PID"
  code=$?
  echo "[wd] agent exited code=$code at $(date -u '+%Y-%m-%dT%H:%M:%SZ'), restart in 5s"
  sleep 5
done
