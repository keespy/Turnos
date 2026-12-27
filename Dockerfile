FROM node:22.13.0-bookworm-slim

ENV HOST=0.0.0.0 \
    PORT=3000 \
    TURNOS_DB=/app/data/turnos.sqlite

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY --chown=node:node src/server.js ./src/server.js
COPY --chown=node:node src/postgres-database.js ./src/postgres-database.js
COPY --chown=node:node public/index.html ./public/index.html
RUN mkdir -p /app/data && chown node:node /app/data

USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3000/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "src/server.js"]
