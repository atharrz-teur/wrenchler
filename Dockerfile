# Stage 1: Build Vite/React/Three.js frontend + TypeScript server
FROM node:22-alpine AS builder
WORKDIR /app

COPY tsconfig.base.json ./
COPY shared/ ./shared/
COPY server/package.json ./server/
COPY web/package.json ./web/

RUN npm install --prefix server && npm install --prefix web

COPY server/ ./server/
COPY web/ ./web/

RUN npm run build --prefix web && npm run build --prefix server

# Stage 2: Lean runtime image
FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=8080

COPY --from=builder /app/server/package.json ./server/
RUN npm install --prefix server --omit=dev

COPY --from=builder /app/server/dist ./server/dist
COPY --from=builder /app/web/dist ./web/dist

EXPOSE 8080
CMD ["node", "server/dist/server/src/index.js"]
