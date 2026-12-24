FROM node:24-slim

ENV NODE_ENV=production
ENV DEPLOYMENT_MODE=cloud
ENV HEALTH_HOST=0.0.0.0
ENV HEALTH_PORT=3000
ENV TZ=Asia/Manila

WORKDIR /app

# Install production dependencies first for optimal Docker layer caching
COPY package*.json ./
RUN npm ci --omit=dev

# Copy application source cleanly (env files are injected at runtime, never baked into image)
COPY index.js ./
COPY src ./src
COPY scripts ./scripts

# Ensure persistent data directory is writable by non-root `node` user
RUN mkdir -p /app/data && chown -R node:node /app

USER node

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.HEALTH_PORT || 3000) + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "index.js"]
