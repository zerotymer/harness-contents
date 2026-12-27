# The harness contents service (references/DEPLOY.md, section 13). No build step: Node runs the TypeScript
# sources. Configuration comes from HCS_* environment variables only; never put a password into the image.
FROM node:24-slim

ENV NODE_ENV=production
WORKDIR /opt/hcs

# Runtime dependencies only. --engine-strict: fail here if the base image's Node is older than package.json allows.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --engine-strict --no-audit --no-fund && npm cache clean --force

COPY src ./src
COPY web ./web

# Owned by the runtime user, so that a named volume mounted here is writable.
RUN install -d -o node -g node -m 0750 /var/lib/hcs /var/log/hcs /var/backups/hcs

# All interfaces of the container; which host address reaches it is decided when the port is published.
ENV HCS_BIND=0.0.0.0:7878 HCS_DB_PATH=/var/lib/hcs/hcs.db
EXPOSE 7878
USER node

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --start-interval=1s \
  CMD ["node", "-e", "fetch('http://127.0.0.1:7878/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]

# node directly, not npm: it receives SIGTERM and closes the database.
CMD ["node", "src/main.ts"]
