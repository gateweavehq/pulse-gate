FROM node:26.15.1-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates ffmpeg mesa-vulkan-drivers libvulkan1 \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
# 3.5.0 hard-depends on every platform. Prune before committing this layer.
RUN npm init -y >/dev/null \
    && npm install --before=2026-12-06T00:00:00Z --no-audit --no-fund @smartspectra/node-sdk@3.5.0 \
    && rm -rf node_modules/@smartspectra/node-sdk-linux-arm64 \
      node_modules/@smartspectra/node-sdk-darwin-arm64 node_modules/@smartspectra/node-sdk-win32-x64 \
    && npm cache clean --force
COPY server.mjs evaluate.mjs steps.mjs ./
USER node
EXPOSE 8080
CMD ["node", "server.mjs"]
