# Stage 1: Build the shared React/Vite/Three.js frontend
FROM node:22-alpine AS web-builder
WORKDIR /src

COPY tsconfig.base.json ./
COPY shared/ ./shared/
COPY web/package.json web/package-lock.json ./web/
RUN npm install --prefix web

COPY web/ ./web/
RUN npm run build --prefix web

# Stage 2: Build the single native Rust binary
FROM rust:1-bookworm AS rust-builder
WORKDIR /app

COPY Cargo.toml Cargo.lock ./
RUN mkdir -p src && echo "fn main() {}" > src/main.rs && cargo build --release --locked && rm -rf src

COPY src/ ./src/
RUN touch src/*.rs && cargo build --release --locked

# Stage 3: Minimal Debian Slim runtime (~90 MB incl. TLS certs + frontend)
FROM debian:bookworm-slim AS runtime
WORKDIR /app

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates tzdata \
  && rm -rf /var/lib/apt/lists/*

ENV PORT=8080
ENV WRENCHLER_DATA_DIR=/app/data
ENV WRENCHLER_WEB_DIST=/app/web/dist

COPY --from=rust-builder /app/target/release/wrenchler /usr/local/bin/wrenchler
COPY --from=web-builder /src/web/dist ./web/dist

EXPOSE 8080
CMD ["wrenchler"]
