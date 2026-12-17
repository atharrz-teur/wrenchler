# Wrenchler (`v1.0.0-beta.1`)

100% local-first Docker observability dashboard featuring a Liquid Glass UI (Light & Dark modes): live container logs, Docker-only overview histograms, reclaimable disk explorer, 2D & 3D network topology mapping, hardware/thermal telemetry, SQL log analytics, interactive PTY shell, alert rules, and automated local maintenance.

## Features
- **Docker Overview & Reclaimable Explorer:** Real-time Docker-only CPU (%), Memory (GB), Disk (%), per-row container CPU/RAM sparklines, sortable columns, `Ctrl+K` command palette, and an explorer for `docker system df` (`Images`, `Build Cache`, `Containers`, `Volumes`) that excludes in-use and shared build cache layers from junk totals.
- **Live Logs, SQL Analytics & PTY Shell:** WebSocket log streaming, split-screen, `Merge Host` / `Merge Stack`, historical time ranges (`15m`–`24h` / custom), `STDOUT`/`STDERR` & regex filtering, repeated line folding, in-browser SQL analytics (`S`), permanent line links, and interactive PTY `Shell` / `Attach PID 1`.
- **2D & 3D Docker Network Map:** Defaults to an orthogonal 2D network bus diagram with a Three.js 3D tier view toggle, grouping bound Compose stacks and highlighting `depends_on` / env-referenced links.
- **Device & Thermals Monitor:** Global host CPU, RAM (GB), filesystems, NIC rates, fan RPMs, GPU metrics, and Linux `hwmon` / `thermal_zone` sensors.
- **Alerts, Schedules & Multi-Host:** 11 built-in event/metric/log alert rules with Discord/Slack/ntfy/Webhook destinations, scheduled Auto-Prune (never auto-deletes volumes) and open-source image Auto-Update with named-volume safeguards, multi-host support (`local`, `docker_tcp`, `wrenchler_agent`), and optional HMAC login auth + action/shell access toggles.

## Quick Start (Local Dev)

```bash
npm install
npm install --prefix server
npm install --prefix web
npm run dev
```

## Docker Deployment

`docker-compose.yml` attaches Wrenchler to an external `internal_docker_network` without publishing host ports directly (designed for reverse proxy or Cloudflare Tunnel access via `http://wrenchler:8080`).

```bash
docker network create internal_docker_network
docker compose up -d --build
```

To expose port `8080` directly to the host instead, add a `ports: ["8080:8080"]` override. See `.env.example` for optional environment variables.

## Tests & Build

```bash
npm test
npm run typecheck
npm run build
```
