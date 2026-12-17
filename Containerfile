FROM docker.io/library/node:22-alpine AS web
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY index.html vite.config.ts tsconfig*.json ./
COPY src src
RUN npm run build

FROM docker.io/library/node:22-alpine AS server
WORKDIR /app
COPY server/package*.json ./
RUN npm ci
COPY server/tsconfig.json ./
COPY server/src src
RUN npm run build && npm prune --omit=dev

FROM docker.io/library/node:22-alpine
WORKDIR /app
ENV NODE_ENV=production STATIC_ROOT=/app/web STORAGE_ROOT=/data
COPY --from=server /app/package.json ./
COPY --from=server /app/node_modules node_modules
COPY --from=server /app/dist dist
COPY --from=web /app/dist web
RUN mkdir /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 3001
CMD ["node", "dist/index.js"]
