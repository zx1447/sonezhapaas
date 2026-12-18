FROM node:20-alpine

RUN apk add --no-cache curl unzip

WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund

# 内置 linux/amd64 nezha-agent（集群 region 为 GCP 台湾，amd64）
ARG NZ_AGENT_VER=v2.3.0
RUN mkdir -p /app/bin \
 && curl -fsSL -o /tmp/agent.zip "https://github.com/nezhahq/agent/releases/download/${NZ_AGENT_VER}/nezha-agent_linux_amd64.zip" \
 && unzip -o /tmp/agent.zip -d /app/bin \
 && chmod +x /app/bin/nezha-agent

COPY server.js agent-watchdog.sh ./
RUN chmod +x agent-watchdog.sh

CMD ["node", "server.js"]
