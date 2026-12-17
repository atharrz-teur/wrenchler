import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express, { type NextFunction, type Request, type Response } from 'express';
import { WebSocketServer, type WebSocket } from 'ws';
import type { AlertDestination, AlertRule, HostKind, StorageCategory } from '../../shared/types.js';
import { AlertEngine } from './alertEngine.js';
import { ConfigStore } from './configStore.js';
import { DeviceMonitor } from './deviceMonitor.js';
import { DockerService } from './dockerService.js';
import { HostManager } from './hostManager.js';
import { MaintenanceScheduler } from './scheduler.js';
import { runLogSqlQuery } from './sqlEngine.js';

const PORT = Number(process.env.PORT ?? 8080);
const COOKIE_NAME = 'wrenchler_session';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
// In dev, tsx runs from server/src; in prod, node runs from server/dist/server/src.
const WEB_DIST = fs.existsSync(path.resolve(__dirname, '../../../web/dist'))
  ? path.resolve(__dirname, '../../../web/dist')
  : path.resolve(__dirname, '../../../../web/dist');

const app = express();
app.use(express.json({ limit: '2mb' }));

const configStore = new ConfigStore();
const localDockerService = new DockerService();
const hostManager = new HostManager(configStore, localDockerService);
const deviceMonitor = new DeviceMonitor();
const alertEngine = new AlertEngine(configStore, localDockerService, deviceMonitor);
const scheduler = new MaintenanceScheduler(configStore, localDockerService, alertEngine);

function parseCookies(header?: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

function getAuthenticatedUser(req: http.IncomingMessage): string | null {
  const sec = configStore.getSecurity();
  if (!sec.authEnabled) return sec.username;
  const cookies = parseCookies(req.headers.cookie);
  const bearer = req.headers.authorization?.startsWith('Bearer ')
    ? req.headers.authorization.slice(7).trim()
    : undefined;
  return configStore.verifySessionToken(cookies[COOKIE_NAME] || bearer);
}

function requireAuth(req: Request, res: Response, next: NextFunction): void {
  const sec = configStore.getSecurity();
  if (!sec.authEnabled) {
    next();
    return;
  }
  const user = getAuthenticatedUser(req);
  if (!user) {
    res.status(401).json({ error: 'Authentication required' });
    return;
  }
  next();
}

function getHostId(req: Request): string {
  const q = req.query.hostId;
  return typeof q === 'string' && q.trim() ? q.trim() : 'local';
}

async function proxyAgentRequest(req: Request, res: Response): Promise<boolean> {
  const hostId = getHostId(req);
  if (hostId === 'local') return false;
  const entry = hostManager.getHostEntry(hostId);
  if (!entry || entry.kind !== 'wrenchler_agent') return false;

  const base = entry.endpoint.replace(/\/$/, '');
  const targetUrl = new URL(req.originalUrl, base);
  targetUrl.searchParams.delete('hostId');

  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (entry.token) headers.Authorization = `Bearer ${entry.token}`;

  const upstream = await fetch(targetUrl.toString(), {
    method: req.method,
    headers,
    body: req.method !== 'GET' && req.method !== 'HEAD' ? JSON.stringify(req.body ?? {}) : undefined,
    signal: AbortSignal.timeout(12000),
  });
  const text = await upstream.text();
  res.status(upstream.status).type('application/json').send(text);
  return true;
}

/* ---------- Public Auth & Health Endpoints ---------- */

app.get('/api/health', async (_req, res) => {
  const [dockerConnected, dockerVersion] = await Promise.all([
    localDockerService.isConnected(),
    localDockerService.getDockerVersion(),
  ]);
  res.json({
    ok: true,
    name: 'wrenchler',
    dockerConnected,
    dockerVersion,
    cloudEnabled: false,
    timestamp: Date.now(),
  });
});

app.get('/api/auth/session', (req, res) => {
  const sec = configStore.getSecurity();
  const user = getAuthenticatedUser(req);
  res.json({
    authRequired: sec.authEnabled,
    authenticated: !sec.authEnabled || Boolean(user),
    username: user ?? undefined,
    enableActions: sec.enableActions,
    enableShell: sec.enableShell,
  });
});

app.post('/api/auth/login', (req, res) => {
  const { username, password } = (req.body ?? {}) as { username?: string; password?: string };
  if (!username || !password || !configStore.verifyCredentials(username, password)) {
    res.status(401).json({ error: 'Invalid username or password' });
    return;
  }
  const token = configStore.signSessionToken(username.trim());
  res.cookie(COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: 'lax',
    maxAge: 7 * 86400_000,
    path: '/',
  });
  res.json({ ok: true, username: username.trim() });
});

app.post('/api/auth/logout', (_req, res) => {
  res.clearCookie(COOKIE_NAME, { path: '/' });
  res.json({ ok: true });
});

/* ---------- Protected API Routes ---------- */

app.use('/api', requireAuth);

app.get('/api/containers', async (req, res) => {
  try {
    if (await proxyAgentRequest(req, res)) return;
    const svc = hostManager.getDockerService(getHostId(req));
    res.json(await svc.listContainers());
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

app.get('/api/containers/updates', async (req, res) => {
  try {
    if (await proxyAgentRequest(req, res)) return;
    const force = req.query.refresh === '1' || req.query.refresh === 'true';
    const svc = hostManager.getDockerService(getHostId(req));
    res.json({ updates: await svc.checkContainerUpdates(force) });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

app.get('/api/containers/:id', async (req, res) => {
  try {
    if (await proxyAgentRequest(req, res)) return;
    const svc = hostManager.getDockerService(getHostId(req));
    const data = await svc.getContainerDetail(req.params.id);
    if (!data.detail) {
      res.status(404).json({ error: 'Container not found' });
      return;
    }
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

app.get('/api/containers/:id/logs', async (req, res) => {
  try {
    if (await proxyAgentRequest(req, res)) return;
    const since = req.query.since ? Number(req.query.since) : undefined;
    const until = req.query.until ? Number(req.query.until) : undefined;
    const tail = req.query.tail ? Number(req.query.tail) : undefined;
    const svc = hostManager.getDockerService(getHostId(req));
    const entries = await svc.getLogsRange(req.params.id, { since, until, tail });
    res.json({ entries });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

app.post('/api/logs/sql', async (req, res) => {
  try {
    if (await proxyAgentRequest(req, res)) return;
    const { query, containerIds, tailPerContainer } = (req.body ?? {}) as {
      query?: string;
      containerIds?: string[];
      tailPerContainer?: number;
    };
    if (!query || !query.trim()) {
      res.status(400).json({ error: 'SQL query is required' });
      return;
    }
    const svc = hostManager.getDockerService(getHostId(req));
    let targetIds = Array.isArray(containerIds) ? containerIds.filter(Boolean) : [];
    if (targetIds.length === 0) {
      const list = await svc.listContainers();
      targetIds = list.containers.map((c) => c.id);
    }
    const logs = await svc.getRecentLogsMulti(
      targetIds,
      Math.min(500, Math.max(40, Number(tailPerContainer ?? 120)))
    );
    const result = runLogSqlQuery(logs, query);
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
  }
});

app.get('/api/containers/:id/update-status', async (req, res) => {
  try {
    if (await proxyAgentRequest(req, res)) return;
    const svc = hostManager.getDockerService(getHostId(req));
    res.json(await svc.checkSingleContainerUpdate(req.params.id));
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

app.post('/api/containers/:id/update', async (req, res) => {
  if (!configStore.getSecurity().enableActions) {
    res.status(403).json({ error: 'Container actions are disabled in Security settings' });
    return;
  }
  try {
    if (await proxyAgentRequest(req, res)) return;
    const svc = hostManager.getDockerService(getHostId(req));
    const detailBefore = await svc.getContainerDetail(req.params.id, false);
    const result = await svc.updateContainer(req.params.id);
    await alertEngine.notifyContainerUpdated(
      detailBefore.detail?.name ?? req.params.id,
      result.image
    );
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

app.post('/api/containers/:id/exec', async (req, res) => {
  if (!configStore.getSecurity().enableShell) {
    res.status(403).json({ error: 'Container shell is disabled in Security settings' });
    return;
  }
  const { command } = req.body as { command?: string };
  if (!command || typeof command !== 'string' || !command.trim()) {
    res.status(400).json({ error: 'Command is required' });
    return;
  }
  try {
    if (await proxyAgentRequest(req, res)) return;
    const svc = hostManager.getDockerService(getHostId(req));
    res.json(await svc.execCommand(req.params.id, command));
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

app.post('/api/containers/:id/:action', async (req, res) => {
  if (!configStore.getSecurity().enableActions) {
    res.status(403).json({ error: 'Container lifecycle actions are disabled in Security settings' });
    return;
  }
  const action = req.params.action;
  if (action !== 'start' && action !== 'stop' && action !== 'restart') {
    res.status(400).json({ error: 'Unsupported action' });
    return;
  }
  try {
    if (await proxyAgentRequest(req, res)) return;
    const svc = hostManager.getDockerService(getHostId(req));
    const result = await svc.performAction(req.params.id, action);
    if (!result.detail) {
      res.status(404).json({ error: 'Container not found' });
      return;
    }
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

app.get('/api/networks/map', async (req, res) => {
  try {
    if (await proxyAgentRequest(req, res)) return;
    const svc = hostManager.getDockerService(getHostId(req));
    res.json(await svc.getNetworkMap());
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

app.get('/api/device/telemetry', async (req, res) => {
  try {
    if (await proxyAgentRequest(req, res)) return;
    const [telemetry, dockerVersion] = await Promise.all([
      deviceMonitor.getLatest(),
      localDockerService.getDockerVersion(),
    ]);
    res.json({
      ...telemetry,
      host: {
        ...telemetry.host,
        dockerVersion,
      },
    });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

app.get('/api/docker/df', async (req, res) => {
  try {
    if (await proxyAgentRequest(req, res)) return;
    const svc = hostManager.getDockerService(getHostId(req));
    res.json(await svc.getDiskUsageReport());
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

app.post('/api/docker/prune', async (req, res) => {
  if (!configStore.getSecurity().enableActions) {
    res.status(403).json({ error: 'Prune actions are disabled in Security settings' });
    return;
  }
  const { target, itemId } = (req.body ?? {}) as {
    target?: 'all' | 'dangling_images' | StorageCategory;
    itemId?: string;
  };
  const validTargets = ['all', 'dangling_images', 'images', 'containers', 'volumes', 'build_cache'];
  if (!target || !validTargets.includes(target)) {
    res.status(400).json({ error: 'Invalid prune target' });
    return;
  }
  try {
    if (await proxyAgentRequest(req, res)) return;
    const svc = hostManager.getDockerService(getHostId(req));
    res.json(await svc.pruneStorage(target, itemId));
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

/* ---------- Instance Config, Hosts, Alerts & Schedules ---------- */

app.get('/api/config', (_req, res) => {
  res.json({
    ...configStore.getPublicConfig(),
    hasPassword: configStore.getSecurity().hasPassword,
  });
});

app.put('/api/config/security', (req, res) => {
  try {
    const updated = configStore.updateSecurity(req.body ?? {});
    res.json({ security: updated, hasPassword: configStore.getSecurity().hasPassword });
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
  }
});

app.put('/api/config/prune-schedule', (req, res) => {
  res.json(configStore.updatePruneSchedule(req.body ?? {}));
});

app.put('/api/config/update-schedule', (req, res) => {
  res.json(configStore.updateUpdateSchedule(req.body ?? {}));
});

app.post('/api/schedules/prune-now', async (_req, res) => {
  try {
    res.json(await scheduler.runPruneNow());
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

app.post('/api/schedules/update-now', async (_req, res) => {
  try {
    res.json(await scheduler.runUpdatesNow());
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

app.get('/api/hosts', async (_req, res) => {
  try {
    res.json({ hosts: await hostManager.listHostStatuses() });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

app.post('/api/hosts', (req, res) => {
  const { name, kind, endpoint, token } = (req.body ?? {}) as {
    name?: string;
    kind?: HostKind;
    endpoint?: string;
    token?: string;
  };
  if (!name?.trim() || !endpoint?.trim() || (kind !== 'docker_tcp' && kind !== 'wrenchler_agent')) {
    res.status(400).json({ error: 'Name, endpoint, and valid host kind are required' });
    return;
  }
  const created = configStore.addHost({
    name: name.trim(),
    kind,
    endpoint: endpoint.trim(),
    token: token?.trim() || undefined,
  });
  res.json(created);
});

app.delete('/api/hosts/:id', (req, res) => {
  try {
    const ok = configStore.removeHost(req.params.id);
    hostManager.removeCachedHost(req.params.id);
    res.json({ ok });
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
  }
});

app.get('/api/alerts', (_req, res) => {
  res.json({
    rules: configStore.getAlerts(),
    destinations: configStore.getDestinations(),
    ...alertEngine.getHistory(),
  });
});

app.post('/api/alerts', (req, res) => {
  const body = (req.body ?? {}) as Partial<AlertRule>;
  if (!body.name?.trim() || !body.kind || !body.expression?.trim()) {
    res.status(400).json({ error: 'name, kind, and expression are required' });
    return;
  }
  const created = configStore.upsertAlert({
    ...body,
    name: body.name.trim(),
    kind: body.kind,
    expression: body.expression.trim(),
  });
  res.json(created);
});

app.patch('/api/alerts/:id', (req, res) => {
  const { enabled } = (req.body ?? {}) as { enabled?: boolean };
  if (typeof enabled !== 'boolean') {
    res.status(400).json({ error: 'enabled boolean is required' });
    return;
  }
  const updated = configStore.toggleAlert(req.params.id, enabled);
  if (!updated) {
    res.status(404).json({ error: 'Alert rule not found' });
    return;
  }
  res.json(updated);
});

app.delete('/api/alerts/:id', (req, res) => {
  res.json({ ok: configStore.deleteAlert(req.params.id) });
});

app.post('/api/alerts/read', (_req, res) => {
  alertEngine.markRead();
  res.json({ ok: true });
});

app.post('/api/destinations', (req, res) => {
  const { name, kind, url, enabled } = (req.body ?? {}) as Partial<AlertDestination>;
  if (!name?.trim() || !kind || !url?.trim()) {
    res.status(400).json({ error: 'name, kind, and url are required' });
    return;
  }
  res.json(
    configStore.addDestination({
      name: name.trim(),
      kind,
      url: url.trim(),
      enabled: enabled ?? true,
    })
  );
});

app.post('/api/destinations/:id/test', async (req, res) => {
  const dest = configStore.getDestinations().find((d) => d.id === req.params.id);
  if (!dest) {
    res.status(404).json({ error: 'Destination not found' });
    return;
  }
  res.json(await alertEngine.testDestination(dest));
});

app.delete('/api/destinations/:id', (req, res) => {
  res.json({ ok: configStore.deleteDestination(req.params.id) });
});

/* ---------- Static Frontend SPA ---------- */

if (fs.existsSync(WEB_DIST)) {
  app.use(express.static(WEB_DIST));
  app.get('/{*splat}', (_req, res) => {
    res.sendFile(path.join(WEB_DIST, 'index.html'));
  });
}

/* ---------- HTTP + Multi-Path WebSockets (Logs + Interactive PTY Terminal) ---------- */

const server = http.createServer(app);
const logsWss = new WebSocketServer({ noServer: true });
const termWss = new WebSocketServer({ noServer: true });

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
  if (configStore.getSecurity().authEnabled && !getAuthenticatedUser(req)) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    socket.destroy();
    return;
  }

  if (url.pathname === '/ws/logs') {
    logsWss.handleUpgrade(req, socket, head, (ws) => logsWss.emit('connection', ws, req));
  } else if (url.pathname === '/ws/terminal') {
    termWss.handleUpgrade(req, socket, head, (ws) => termWss.emit('connection', ws, req));
  } else {
    socket.destroy();
  }
});

logsWss.on('connection', async (ws: WebSocket, req) => {
  const url = new URL(req.url ?? '/ws/logs', `http://${req.headers.host ?? 'localhost'}`);
  const containerIds = (url.searchParams.get('ids') ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const hostId = url.searchParams.get('hostId') || 'local';
  const tail = Math.min(500, Math.max(20, Number(url.searchParams.get('tail') ?? 120) || 120));

  if (containerIds.length === 0) {
    ws.send(JSON.stringify({ type: 'error', message: 'Missing container ids query param' }));
    ws.close();
    return;
  }

  const svc = hostManager.getDockerService(hostId);
  const unsubscribers: Array<() => void> = [];
  for (const id of containerIds) {
    const unsub = await svc.subscribeLogs(
      id,
      tail,
      (entry) => {
        void alertEngine.evaluateLogEntry(entry);
        if (ws.readyState === ws.OPEN) {
          ws.send(JSON.stringify({ type: 'log', entry }));
        }
      },
      (err) => {
        if (ws.readyState === ws.OPEN) {
          ws.send(JSON.stringify({ type: 'error', message: err.message }));
        }
      }
    );
    unsubscribers.push(unsub);
  }

  ws.on('close', () => {
    for (const unsub of unsubscribers) unsub();
  });
});

termWss.on('connection', async (ws: WebSocket, req) => {
  if (!configStore.getSecurity().enableShell) {
    ws.send(JSON.stringify({ type: 'error', message: 'Container shell is disabled in Security settings' }));
    ws.close();
    return;
  }

  const url = new URL(req.url ?? '/ws/terminal', `http://${req.headers.host ?? 'localhost'}`);
  const containerId = url.searchParams.get('id')?.trim();
  const hostId = url.searchParams.get('hostId') || 'local';
  const mode = url.searchParams.get('mode') === 'attach' ? 'attach' : 'shell';
  const shellCmd = url.searchParams.get('shell') || '/bin/sh';

  if (!containerId) {
    ws.send(JSON.stringify({ type: 'error', message: 'Missing container id' }));
    ws.close();
    return;
  }

  try {
    const svc = hostManager.getDockerService(hostId);
    const session = await svc.openPtySession(containerId, mode, shellCmd);

    if (ws.readyState === ws.OPEN) {
      ws.send(JSON.stringify({ type: 'ready', mode }));
    }

    session.stream.on('data', (chunk: Buffer | string) => {
      if (ws.readyState === ws.OPEN) {
        const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : chunk;
        ws.send(JSON.stringify({ type: 'data', data: text }));
      }
    });

    session.stream.on('end', () => {
      if (ws.readyState === ws.OPEN) {
        ws.send(JSON.stringify({ type: 'exit' }));
        ws.close();
      }
    });

    session.stream.on('error', (err: Error) => {
      if (ws.readyState === ws.OPEN) {
        ws.send(JSON.stringify({ type: 'error', message: err.message }));
      }
    });

    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw.toString('utf8')) as {
          type: 'input' | 'resize';
          data?: string;
          cols?: number;
          rows?: number;
        };
        if (msg.type === 'input' && typeof msg.data === 'string') {
          session.stream.write(msg.data);
        } else if (msg.type === 'resize' && msg.cols && msg.rows) {
          void session.resize(msg.cols, msg.rows);
        }
      } catch {
        // ignore malformed terminal messages
      }
    });

    ws.on('close', () => {
      session.stream.destroy?.();
    });
  } catch (err) {
    if (ws.readyState === ws.OPEN) {
      ws.send(JSON.stringify({ type: 'error', message: (err as Error).message }));
      ws.close();
    }
  }
});

server.listen(PORT, () => {
  console.log(`Wrenchler API listening on http://127.0.0.1:${PORT}`);
});

function shutdown() {
  scheduler.dispose();
  alertEngine.dispose();
  deviceMonitor.dispose();
  server.close(() => process.exit(0));
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
