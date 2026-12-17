<div align="center">

<a href="#installation">
  <img src="./docs/hero-banner.svg" alt="Wrenchler — Local-First Docker Observability Banner" width="100%" />
</a>

<br />

<img src="./logo/wrenchler-nobg.png" alt="Wrenchler Logo" width="76" />

<h1>Wrenchler</h1>

<p>
  <strong>100% local-first Docker observability dashboard</strong> with a <strong>Liquid Glass UI</strong> (Light &amp; Dark modes),<br/>
  <strong>2D &amp; 3D Network Topology Maps</strong>, <strong>Hardware Thermals</strong>, <strong>SQL Log Analytics</strong>, <strong>Interactive PTY Shell</strong>, and <strong>Automated Local Maintenance</strong>.
</p>

<p>
  <a href="https://github.com/atharrz-teur/wrenchler/releases/tag/v1.0.0-beta.1"><img src="https://img.shields.io/badge/release-v1.0.0--beta.1-9de7e2?style=for-the-badge&labelColor=131229" alt="Release Beta" /></a>
  <img src="https://img.shields.io/badge/cloud-zero%20%2F%20local--only-c3ee79?style=for-the-badge&labelColor=131229" alt="100% Local Only" />
  <img src="https://img.shields.io/badge/docker-ready-ecbeea?style=for-the-badge&labelColor=131229" alt="Docker Ready" />
  <img src="https://img.shields.io/badge/backend-Rust%20%2B%20Axum-f9f378?style=for-the-badge&labelColor=131229" alt="Rust + Axum" />
  <img src="https://img.shields.io/badge/ui-React%2019%20%2B%20Three.js-d7a9ec?style=for-the-badge&labelColor=131229" alt="React 19 + Three.js" />
</p>

<p>
  <a href="#-features">Features</a> •
  <a href="#-installation">Installation</a> •
  <a href="#-zero-port-tunnel--reverse-proxy">Zero-Port Tunnel</a> •
  <a href="#-configuration--security">Configuration</a> •
  <a href="#-sql--shortcuts">SQL &amp; Shortcuts</a> •
  <a href="#-local-development">Local Dev</a>
</p>

</div>

---

<div align="center">
  <img src="./docs/feature-showcase.svg" alt="Wrenchler Network Topology, SQL Logs PTY, and Thermals Showcase" width="100%" />
</div>

<br />

## ✨ Features

| Category | What Wrenchler Delivers (100% Locally) |
| :--- | :--- |
| **📊 Docker-Only Overview** | Shows **Docker CPU (%)**, **Docker Memory (GB)**, **Docker Disk (%)**, and rolling histograms isolated from non-Docker OS load, plus sortable container tables with inline CPU/RAM sparklines, column picker, pagination, and `Ctrl+K` Command Palette. |
| **🧹 Reclaimable Space Explorer** | Explorer-style inspector over `docker system df` (`Images`, `Build Cache`, `Containers` RW layers, `Volumes`). Excludes `InUse` and `Shared` build cache layers from junk totals to match Docker Engine reality, with safe single-item or category pruning. |
| **🌐 2D & 3D Network Topology Map** | Defaults to an **orthogonal 2D network bus diagram** (`Network Bus` + Compose stack clusters + `depends_on` / env-ref links + active network filters) with an instant toggle to a **3D Three.js WebGL constellation**. |
| **🪵 Live Logs, Time Ranges & Merge** | Real-time WebSocket demuxed streaming (`STDOUT`/`STDERR`), split-screen (up to 4 panes), **Merge Host** & **Merge Stack**, historical time ranges (`Live`, `15m`, `1h`, `6h`, `24h`, custom), regex/level filtering (`trace`–`fatal`), JSON formatting, line folding (`×N`), permanent line links, and `.log` downloads. |
| **🧮 SQL Log Analytics (`S`)** | Native Rust in-memory SQL engine inside your browser drawer (`SELECT ... FROM logs WHERE ... GROUP BY ... ORDER BY ... LIMIT`), supporting `COUNT(*)`, `COUNT(DISTINCT ...)`, `MIN`, `MAX`, `LIKE`/`ILIKE`, `IN`, and `json.<field>` queries with CSV export. |
| **💻 Interactive PTY Terminal** | Direct browser terminal over `/ws/terminal` with **Interactive Shell** (`/bin/sh` or `/bin/bash`) and **Attach PID 1** streaming modes. |
| **🌡️ Device & Thermals Monitor** | Dedicated host telemetry tab displaying **Global CPU / RAM (GB) / Disk**, per-core CPU bars, Linux `hwmon` & `thermal_zone` radial sensors, fan RPM gauges, GPU adapters, and NIC RX/TX throughput. |
| **🔔 Alerts & Webhooks** | **11 built-in local rules** (OOM kill, unhealthy, non-zero exit, restart, updated, CPU/RAM/disk/volume thresholds, `error`/`fatal` logs) + custom rule builder and **Discord**, **Slack**, **ntfy**, or **Generic JSON** webhooks. |
| **🔄 Auto-Prune & Image Updater** | Checks public OCI registries (`Docker Hub`, `ghcr.io`, `quay.io`, `lscr.io`, `gcr.io`) and updates containers in-place with automatic rollback. Includes **Scheduled Auto-Update** (`wrenchler_only`, `labelled`, `all_open_source`), named-volume database safeguards, and **Scheduled Auto-Prune** (never auto-deletes named volumes). |
| **🔒 Security & Multi-Host** | Optional username/password login with HMAC-signed HTTP cookies (`scrypt` hashed), granular **Actions** and **PTY Shell** toggles, plus **Settings → Hosts** for remote `Docker TCP (2375)` or `Wrenchler Agent (HTTP/S)` nodes. |

---

## 📦 Installation

### Prerequisites
- **Docker Engine** (`20.10+`) and **Docker Compose v2** (`docker compose`)
- Linux host recommended for hardware `/sys/class/hwmon` thermal sensors (Windows/macOS Docker Desktop still supports all container logs, SQL, PTY, storage explorer, and 2D/3D network map features)

---

### Option A: Quick Start with Local Port `8080` (Recommended for Local / LAN)

By default, [`docker-compose.yml`](./docker-compose.yml) attaches Wrenchler to an external `internal_docker_network` **without exposing ports to the host OS** (ready for Cloudflare Tunnels / reverse proxies). To access Wrenchler directly at `http://localhost:8080`, add a one-line `docker-compose.override.yml`:

#### 1. Clone the repository
```bash
git clone https://github.com/atharrz-teur/wrenchler.git
cd wrenchler
```

#### 2. Create the shared Docker network
```bash
docker network create internal_docker_network
```

#### 3. Expose port `8080` via `docker-compose.override.yml`
```bash
cat <<'EOF' > docker-compose.override.yml
services:
  wrenchler:
    ports:
      - "8080:8080"
EOF
```

<details>
<summary>🪟 PowerShell snippet (if deploying on Windows)</summary>

```powershell
@"
services:
  wrenchler:
    ports:
      - "8080:8080"
"@ | Set-Content docker-compose.override.yml -Encoding utf8
```

</details>

#### 4. Build and start Wrenchler
```bash
docker compose up -d --build
```

Open **`http://localhost:8080`** (or **`http://<your-server-ip>:8080`**) in your browser. 🎉

---

### Option B: Zero-Port Tunnel / Reverse Proxy (`cloudflared`, Traefik, Nginx)

If you run your reverse proxy or `cloudflared` container on the same host and do **not** want port `8080` exposed on the OS:

```bash
git clone https://github.com/atharrz-teur/wrenchler.git
cd wrenchler
docker network create internal_docker_network   # skip if already created
docker compose up -d --build
```

Point your Cloudflare Zero Trust Tunnel / Nginx / Caddy / Traefik upstream directly to the container service inside `internal_docker_network`:

```text
http://wrenchler:8080
```

> [!TIP]
> Because Wrenchler streams live logs and interactive PTY shells over WebSockets (`/ws/logs` and `/ws/terminal`), ensure your reverse proxy forwards `Upgrade` and `Connection: upgrade` headers cleanly.

---

### Option C: Updating Wrenchler

To pull the latest commits from `main` and rebuild while keeping persistent data in `./data`:

```bash
git pull origin main
docker compose up -d --build --remove-orphans
```

---

## ⚙️ Configuration & Security

Runtime settings (alerts, webhook destinations, remote hosts, schedules, and optional login credentials) are saved automatically inside `./data/wrenchler-config.json` (mounted at `/app/data`).

### Environment Variables

See [`.env.example`](./.env.example). You can pass these inside `docker-compose.yml` or an `.env` file:

| Variable | Default | Description |
| :--- | :--- | :--- |
| `PORT` | `8080` | HTTP & WebSocket server port inside container. |
| `WRENCHLER_DATA_DIR` | `/app/data` | Directory where `wrenchler-config.json` is stored (`./data` locally). |
| `WRENCHLER_USERNAME` | `admin` | Optional initial login username. Setting both username and password enables auth at first boot. |
| `WRENCHLER_PASSWORD` | _(unset)_ | Optional initial login password (hashed with `scrypt`). Can also be configured anytime in **Settings → Security**. |
| `WRENCHLER_ENABLE_ACTIONS` | `true` | Set to `false` to disable container `start`, `stop`, `restart`, `update`, and `prune` actions globally. |
| `WRENCHLER_ENABLE_SHELL` | `true` | Set to `false` to disable `/ws/terminal` interactive PTY shell and PID 1 attach sessions. |
| `DOCKER_HOST` | Docker socket | Optional custom Docker daemon socket or TCP endpoint. |

### Open-Source Auto-Update Labels

When **Scheduled Auto-Update** is enabled under **Settings → Updates**:
- `dev.wrenchler.update=auto` (or `dev.dozzle.update=auto`) — opts a container into `labelled` auto-update mode.
- `dev.wrenchler.update=off` (or `dev.dozzle.update=off`) — excludes stateful containers/databases from automatic updates. Containers backed by named volumes are automatically flagged with a **Named-Volume Safety Notice**.

### Multi-Host Agent Setup

Under **Settings → Hosts**, you can connect additional Docker nodes alongside your local socket:
1. Deploy Wrenchler on the remote node (optionally enable login or place behind a private WireGuard / Tailscale / tunnel endpoint).
2. On your primary Wrenchler instance, open **Settings → Hosts** and add:
   - **Wrenchler Agent (HTTP/S)**: full API + logs + telemetry + network + PTY proxy (`https://agent.example.local` or `http://10.0.0.12:8080`).
   - **Docker TCP Socket (2375)**: direct connection to an exposed Docker daemon TCP socket.

---

## ⌨️ SQL & Shortcuts

<details>
<summary><strong>Keyboard Shortcuts</strong></summary>

| Shortcut | Context | Action |
| :--- | :--- | :--- |
| `Ctrl + K` / `Cmd + K` | Global | Open / close the Command Palette (jump to views, merge stacks, open container logs) |
| `S` | Logs view (outside inputs) | Open the **SQL Log Analytics** drawer for the active container, split view, or merged host/stack |
| `Ctrl + Enter` / `Cmd + Enter` | SQL Analytics Editor | Execute current SQL query |
| `Ctrl + C` / `Ctrl + D` | PTY Terminal Modal | Send `SIGINT` / `EOF` to active container shell |

</details>

<details>
<summary><strong>SQL Analytics Cookbook (press <code>S</code>)</strong></summary>

Available columns: `id`, `timestamp`, `container`, `level`, `stream`, `message`, `raw`, and `json.<field>` for structured JSON logs.

```sql
-- Count log volume by severity level
SELECT level, COUNT(*) AS total
FROM logs
GROUP BY level
ORDER BY total DESC;
```

```sql
-- Inspect latest errors and fatal events across merged containers
SELECT timestamp, container, level, message
FROM logs
WHERE level IN ('error', 'fatal')
ORDER BY timestamp DESC
LIMIT 50;
```

```sql
-- Filter structured JSON logs by status code or substring
SELECT container, json.method, json.status, message
FROM logs
WHERE json.status >= 500 OR message ILIKE '%timeout%'
LIMIT 30;
```

</details>

---

## 🛠️ Local Development

Requires **Rust (1.80+)** and **Node.js 22+** (to build/serve the Vite frontend):

```bash
git clone https://github.com/atharrz-teur/wrenchler.git
cd wrenchler

# Build or run the React frontend
npm install --prefix web
npm run build --prefix web

# Run Rust tests and start the native API + SPA server
cargo test
cargo run --release
```

For hot-reloading UI development, run `npm run dev --prefix web` (`http://localhost:5173`, proxied to Rust backend on `:8080`) alongside `cargo run`.

Run checks and production builds:

```bash
cargo test --locked              # Unit tests (log parser, SQL engine, topology, disk junk, config/scrypt, serde)
cargo build --release --locked   # Stripped single native binary (target/release/wrenchler)
npm run typecheck --prefix web   # Frontend TypeScript check
```

### Tech Stack & Layout

```text
wrenchler/
├── Cargo.toml / Cargo.lock  # Native Rust backend crate (Axum 0.8, Tokio, Bollard, Reqwest, Sysinfo)
├── Dockerfile               # 3-stage build: React frontend + native Rust binary -> Debian Slim runtime
├── src/
│   ├── main.rs              # Axum HTTP + cookie HMAC auth + /ws/logs & /ws/terminal WebSockets + SPA fallback
│   ├── types.rs             # Strongly typed camelCase JSON API & telemetry contracts
│   ├── docker_service.rs    # Async Bollard Docker Engine client, PTY shell/attach, stats, range logs & prune
│   ├── disk_report.rs       # Reclaimable disk report excluding InUse/Shared build cache layers from junk
│   ├── network_mapper.rs    # Bridge topology, Compose stack clusters & depends_on/env-ref peer inference
│   ├── sql_engine.rs        # Native in-memory SQL query engine over container logs
│   ├── device_monitor.rs    # Sysinfo host CPU/RAM/disk/NIC + Linux /host/sys hwmon & thermal_zone probes
│   ├── image_updater.rs     # Public OCI v2 registry manifest check & safe container recreate with rollback
│   ├── alert_engine.rs      # Docker event listener, 15s metric evaluator, log rules & webhooks
│   ├── scheduler.rs         # Daily/weekly Auto-Prune (never deletes named volumes) & Auto-Update loops
│   ├── host_manager.rs      # Multi-host local, Docker TCP & Wrenchler Agent proxying
│   └── config_store.rs      # JSON persistence, scrypt password hashing (Rust & migrated hashes) & HMAC cookies
├── shared/types.ts          # Frontend/API TypeScript definitions
└── web/src/                 # React 19, Vite 6, Three.js 3D topology, Framer Motion, Liquid Glass CSS
```

---

<div align="center">
  <sub>Built with ☕ &amp; 100% local containers · Designed around Liquid Glass (<code>#ecbeea</code> · <code>#9de7e2</code> · <code>#f9f378</code> · <code>#c3ee79</code> · <code>#d7a9ec</code>)</sub>
</div>
