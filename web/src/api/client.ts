import type {
  AlertDestination,
  AlertRule,
  AlertTriggerEvent,
  AuthSessionState,
  ContainerDetail,
  ContainerSummary,
  ContainerUpdateInfo,
  DeviceTelemetry,
  DockerDiskUsageReport,
  HostConfigEntry,
  HostHealthStatus,
  HostKind,
  LogEntry,
  NetworkMapGraph,
  PruneScheduleConfig,
  SecuritySettings,
  SqlQueryResponse,
  StorageCategory,
  UpdateScheduleConfig,
  WrenchlerInstanceConfig,
} from '../../../shared/types';

export interface HealthResponse {
  ok: boolean;
  name: string;
  dockerConnected: boolean;
  dockerVersion?: string;
  cloudEnabled: false;
  timestamp: number;
}

let activeHostId = 'local';

export function setApiHostId(hostId: string): void {
  activeHostId = hostId || 'local';
}

export function getApiHostId(): string {
  return activeHostId;
}

function withHost(path: string, hostOverride?: string): string {
  const hid = hostOverride ?? activeHostId;
  if (!hid || hid === 'local') return path;
  const sep = path.includes('?') ? '&' : '?';
  return `${path}${sep}hostId=${encodeURIComponent(hid)}`;
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json' },
    credentials: 'same-origin',
    ...init,
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error((body as { error?: string }).error ?? `Request failed (${res.status})`);
  }
  return (await res.json()) as T;
}

export const api = {
  health: () => fetchJson<HealthResponse>('/api/health'),

  /* Auth */
  getSession: () => fetchJson<AuthSessionState>('/api/auth/session'),
  login: (username: string, password: string) =>
    fetchJson<{ ok: boolean; username: string }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username, password }),
    }),
  logout: () => fetchJson<{ ok: boolean }>('/api/auth/logout', { method: 'POST' }),

  /* Containers & Logs */
  listContainers: () =>
    fetchJson<{ dockerConnected: boolean; containers: ContainerSummary[] }>(withHost('/api/containers')),
  getContainerUpdates: (refresh = false) =>
    fetchJson<{ updates: ContainerUpdateInfo[] }>(
      withHost(`/api/containers/updates${refresh ? '?refresh=1' : ''}`)
    ),
  checkSingleUpdate: (id: string) =>
    fetchJson<ContainerUpdateInfo>(withHost(`/api/containers/${encodeURIComponent(id)}/update-status`)),
  updateContainer: (id: string) =>
    fetchJson<{ updatedContainerId: string; image: string; rolledBack: boolean }>(
      withHost(`/api/containers/${encodeURIComponent(id)}/update`),
      { method: 'POST' }
    ),
  getContainerDetail: (id: string) =>
    fetchJson<{ dockerConnected: boolean; detail: ContainerDetail }>(
      withHost(`/api/containers/${encodeURIComponent(id)}`)
    ),
  getLogsRange: (id: string, opts: { since?: number; until?: number; tail?: number }) => {
    const qs = new URLSearchParams();
    if (opts.since) qs.set('since', String(opts.since));
    if (opts.until) qs.set('until', String(opts.until));
    if (opts.tail) qs.set('tail', String(opts.tail));
    return fetchJson<{ entries: LogEntry[] }>(
      withHost(`/api/containers/${encodeURIComponent(id)}/logs?${qs.toString()}`)
    );
  },
  runSqlLogs: (query: string, containerIds?: string[], tailPerContainer = 150) =>
    fetchJson<SqlQueryResponse>(withHost('/api/logs/sql'), {
      method: 'POST',
      body: JSON.stringify({ query, containerIds, tailPerContainer }),
    }),
  containerAction: (id: string, action: 'start' | 'stop' | 'restart') =>
    fetchJson<{ dockerConnected: boolean; detail: ContainerDetail }>(
      withHost(`/api/containers/${encodeURIComponent(id)}/${action}`),
      { method: 'POST' }
    ),
  execContainer: (id: string, command: string) =>
    fetchJson<{ output: string; exitCode: number }>(
      withHost(`/api/containers/${encodeURIComponent(id)}/exec`),
      {
        method: 'POST',
        body: JSON.stringify({ command }),
      }
    ),

  /* Network & Telemetry */
  getNetworkMap: () => fetchJson<NetworkMapGraph>(withHost('/api/networks/map')),
  getDeviceTelemetry: () => fetchJson<DeviceTelemetry>(withHost('/api/device/telemetry')),
  getDockerDiskUsage: () => fetchJson<DockerDiskUsageReport>(withHost('/api/docker/df')),
  pruneDockerStorage: (target: 'all' | 'dangling_images' | StorageCategory, itemId?: string) =>
    fetchJson<{ reclaimedBytes: number; deletedCount: number }>(withHost('/api/docker/prune'), {
      method: 'POST',
      body: JSON.stringify({ target, itemId }),
    }),

  /* Config, Hosts, Alerts, Schedules */
  getConfig: () => fetchJson<WrenchlerInstanceConfig & { hasPassword: boolean }>('/api/config'),
  updateSecurity: (patch: {
    authEnabled?: boolean;
    username?: string;
    password?: string;
    enableActions?: boolean;
    enableShell?: boolean;
  }) =>
    fetchJson<{ security: SecuritySettings; hasPassword: boolean }>('/api/config/security', {
      method: 'PUT',
      body: JSON.stringify(patch),
    }),
  updatePruneSchedule: (patch: Partial<PruneScheduleConfig>) =>
    fetchJson<PruneScheduleConfig>('/api/config/prune-schedule', {
      method: 'PUT',
      body: JSON.stringify(patch),
    }),
  updateUpdateSchedule: (patch: Partial<UpdateScheduleConfig>) =>
    fetchJson<UpdateScheduleConfig>('/api/config/update-schedule', {
      method: 'PUT',
      body: JSON.stringify(patch),
    }),
  runPruneNow: () =>
    fetchJson<{ reclaimedBytes: number; deletedCount: number }>('/api/schedules/prune-now', {
      method: 'POST',
    }),
  runUpdatesNow: () =>
    fetchJson<{ updatedCount: number; checkedCount: number }>('/api/schedules/update-now', {
      method: 'POST',
    }),
  getHosts: () => fetchJson<{ hosts: HostHealthStatus[] }>('/api/hosts'),
  addHost: (host: { name: string; kind: HostKind; endpoint: string; token?: string }) =>
    fetchJson<HostConfigEntry>('/api/hosts', {
      method: 'POST',
      body: JSON.stringify(host),
    }),
  removeHost: (id: string) =>
    fetchJson<{ ok: boolean }>(`/api/hosts/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  getAlerts: () =>
    fetchJson<{
      rules: AlertRule[];
      destinations: AlertDestination[];
      events: AlertTriggerEvent[];
      unreadCount: number;
    }>('/api/alerts'),
  saveAlert: (rule: Partial<AlertRule> & Pick<AlertRule, 'name' | 'kind' | 'expression'>) =>
    fetchJson<AlertRule>('/api/alerts', {
      method: 'POST',
      body: JSON.stringify(rule),
    }),
  toggleAlert: (id: string, enabled: boolean) =>
    fetchJson<AlertRule>(`/api/alerts/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ enabled }),
    }),
  deleteAlert: (id: string) =>
    fetchJson<{ ok: boolean }>(`/api/alerts/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  markAlertsRead: () => fetchJson<{ ok: boolean }>('/api/alerts/read', { method: 'POST' }),
  addDestination: (dest: Omit<AlertDestination, 'id' | 'createdAt'>) =>
    fetchJson<AlertDestination>('/api/destinations', {
      method: 'POST',
      body: JSON.stringify(dest),
    }),
  testDestination: (id: string) =>
    fetchJson<{ ok: boolean; error?: string }>(`/api/destinations/${encodeURIComponent(id)}/test`, {
      method: 'POST',
    }),
  deleteDestination: (id: string) =>
    fetchJson<{ ok: boolean }>(`/api/destinations/${encodeURIComponent(id)}`, { method: 'DELETE' }),
};

export function openLogStream(
  containerIds: string[],
  tail: number,
  onLog: (entry: LogEntry) => void,
  onStatus?: (state: 'connecting' | 'open' | 'closed' | 'error') => void
): () => void {
  if (containerIds.length === 0) return () => {};
  onStatus?.('connecting');
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const qs = new URLSearchParams({
    ids: containerIds.join(','),
    tail: String(tail),
    hostId: activeHostId,
  });
  const ws = new WebSocket(`${proto}//${window.location.host}/ws/logs?${qs.toString()}`);

  ws.onopen = () => onStatus?.('open');
  ws.onerror = () => onStatus?.('error');
  ws.onclose = () => onStatus?.('closed');
  ws.onmessage = (evt) => {
    try {
      const payload = JSON.parse(evt.data as string) as { type: string; entry?: LogEntry };
      if (payload.type === 'log' && payload.entry) {
        onLog(payload.entry);
      }
    } catch {
      // ignore malformed frames
    }
  };

  return () => {
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
      ws.close();
    }
  };
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const val = bytes / Math.pow(1024, i);
  return `${val >= 100 ? val.toFixed(0) : val.toFixed(val >= 10 ? 1 : 2)} ${units[i]}`;
}

export function formatBps(bps: number): string {
  if (!Number.isFinite(bps) || bps <= 0) return '0 B/s';
  return `${formatBytes(bps)}/s`;
}

export function formatUptime(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d}d ${h}h ${m}m`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m ${s % 60}s`;
}

export function formatRelativeCreated(createdInput: number | string): string {
  const tsMs = typeof createdInput === 'number' ? createdInput * 1000 : new Date(createdInput).getTime();
  if (!Number.isFinite(tsMs) || tsMs <= 0) return '—';
  const diffSec = Math.max(0, Math.floor((Date.now() - tsMs) / 1000));
  if (diffSec < 60) return 'just now';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} mins ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} hours ago`;
  const days = Math.floor(diffSec / 86400);
  if (days === 1) return 'yesterday';
  if (days < 7) return `${days} days ago`;
  if (days < 14) return 'last week';
  if (days < 30) return `${Math.floor(days / 7)} weeks ago`;
  if (days < 60) return 'last month';
  return `${Math.floor(days / 30)} months ago`;
}
