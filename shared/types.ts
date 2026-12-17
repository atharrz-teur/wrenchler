export type ContainerState = 'running' | 'paused' | 'exited' | 'restarting' | 'created' | 'dead';

export interface ContainerPort {
  ip?: string;
  privatePort: number;
  publicPort?: number;
  type: 'tcp' | 'udp' | string;
}

export interface ContainerMount {
  type: string;
  source: string;
  destination: string;
  mode: string;
  rw: boolean;
}

export interface ContainerNetworkAttachment {
  networkId: string;
  networkName: string;
  ipAddress: string;
  gateway: string;
  macAddress: string;
  aliases: string[];
}

export interface ContainerStats {
  cpuPercent: number;
  memoryUsageBytes: number;
  memoryLimitBytes: number;
  memoryPercent: number;
  netRxBytes: number;
  netTxBytes: number;
  netRxRateBps: number;
  netTxRateBps: number;
  blockReadBytes: number;
  blockWriteBytes: number;
  blockReadRateBps?: number;
  blockWriteRateBps?: number;
  pids: number;
  timestamp: number;
}

export interface ContainerSummary {
  id: string;
  shortId: string;
  name: string;
  image: string;
  state: ContainerState;
  status: string;
  health?: 'healthy' | 'unhealthy' | 'starting' | 'none';
  created: number;
  startedAt?: string;
  restartCount: number;
  stack?: string;
  service?: string;
  hasNamedVolume?: boolean;
  diskRwBytes?: number;
  diskRootFsBytes?: number;
  ports: ContainerPort[];
  networks: string[];
  stats: ContainerStats;
}

export interface ContainerDetail extends ContainerSummary {
  command: string;
  entrypoint: string[];
  env: string[];
  labels: Record<string, string>;
  mounts: ContainerMount[];
  networkDetails: ContainerNetworkAttachment[];
}

export type ImageUpdateStatus =
  | 'update_available'
  | 'up_to_date'
  | 'local_only'
  | 'pinned_digest'
  | 'check_failed';

export interface ContainerUpdateInfo {
  containerId: string;
  image: string;
  isOpenSource: boolean;
  registry?: string;
  repository?: string;
  tag?: string;
  sourceUrl?: string;
  localDigest?: string;
  remoteDigest?: string;
  status: ImageUpdateStatus;
  checkedAt: number;
  error?: string;
}

export type LogLevel = 'info' | 'warn' | 'error' | 'debug' | 'fatal' | 'trace' | 'unknown';

export interface LogEntry {
  id: string;
  containerId: string;
  containerName: string;
  timestamp: string;
  stream: 'stdout' | 'stderr';
  level: LogLevel;
  message: string;
  raw: string;
  json?: Record<string, unknown>;
}

export interface DockerNetworkInfo {
  id: string;
  shortId: string;
  name: string;
  driver: string;
  scope: string;
  internal: boolean;
  attachable: boolean;
  enableIPv6: boolean;
  subnet: string;
  gateway: string;
  created: string;
  containerIds: string[];
}

export interface NetworkMapEdge {
  id: string;
  source: string;
  target: string;
  networkId: string;
  networkName: string;
  ipAddress: string;
  aliases: string[];
  trafficBps: number;
  active: boolean;
}

export interface PeerLink {
  id: string;
  sourceId: string;
  targetId: string;
  kind: 'depends_on' | 'env_ref' | 'stack_cluster' | 'net_mode';
  label: string;
  stackName?: string;
  active: boolean;
}

export interface NetworkMapGraph {
  dockerConnected: boolean;
  generatedAt: number;
  networks: DockerNetworkInfo[];
  containers: ContainerSummary[];
  edges: NetworkMapEdge[];
  peerLinks: PeerLink[];
}

export interface ThermalSensor {
  id: string;
  label: string;
  category: 'cpu' | 'gpu' | 'nvme' | 'board' | 'ambient';
  celsius: number;
  maxCelsius: number;
  criticalCelsius: number;
  status: 'cool' | 'warm' | 'hot';
}

export interface DiskMetric {
  device: string;
  mount: string;
  fsType: string;
  usedBytes: number;
  totalBytes: number;
  usedPercent: number;
  readBps: number;
  writeBps: number;
}

export interface NetInterfaceMetric {
  iface: string;
  ip4: string;
  mac: string;
  speedMbps: number;
  operstate: string;
  rxBps: number;
  txBps: number;
}

export interface FanMetric {
  id: string;
  label: string;
  rpm: number;
  maxRpm: number;
}

export interface GpuMetric {
  name: string;
  utilizationPercent: number;
  memoryUsedMB: number;
  memoryTotalMB: number;
  temperatureCelsius: number | null;
  powerWatts: number | null;
}

export interface DeviceTelemetry {
  timestamp: number;
  host: {
    hostname: string;
    platform: string;
    distro: string;
    kernel: string;
    arch: string;
    uptimeSeconds: number;
    dockerVersion?: string;
  };
  cpu: {
    brand: string;
    cores: number;
    physicalCores: number;
    speedGhz: number;
    totalLoadPercent: number;
    perCoreLoad: number[];
    loadAvg1m: number;
    loadAvg5m: number;
    loadAvg15m: number;
  };
  memory: {
    totalBytes: number;
    usedBytes: number;
    activeBytes: number;
    cachedBytes: number;
    freeBytes: number;
    swapTotalBytes: number;
    swapUsedBytes: number;
  };
  thermals: ThermalSensor[];
  fans: FanMetric[];
  gpus: GpuMetric[];
  disks: DiskMetric[];
  networkInterfaces: NetInterfaceMetric[];
  history: {
    timestamp: number;
    cpuPercent: number;
    memoryPercent: number;
    maxTempCelsius: number;
    netRxBps: number;
    netTxBps: number;
  }[];
}

export type StorageCategory = 'images' | 'containers' | 'volumes' | 'build_cache';

export interface StorageExplorerItem {
  id: string;
  category: StorageCategory;
  name: string;
  pathOrRef: string;
  sizeBytes: number;
  reclaimableBytes: number;
  sharedBytes: number;
  inUse: boolean;
  reclaimable: boolean;
  reason: string;
  createdAt: string;
  lastUsedAt?: string;
  meta: Record<string, string | number | boolean>;
}

export interface DockerDiskUsageReport {
  dockerConnected: boolean;
  generatedAt: number;
  totalBytes: number;
  reclaimableBytes: number;
  categories: Record<
    StorageCategory,
    { totalBytes: number; reclaimableBytes: number; count: number; junkCount: number }
  >;
  items: StorageExplorerItem[];
}

/* ---------- New Feature Types (Dozzle Feature Parity, Local-Only) ---------- */

export interface SecuritySettings {
  authEnabled: boolean;
  username: string;
  enableActions: boolean;
  enableShell: boolean;
}

export interface AuthSessionState {
  authRequired: boolean;
  authenticated: boolean;
  username?: string;
  enableActions: boolean;
  enableShell: boolean;
}

export type HostKind = 'local' | 'docker_tcp' | 'wrenchler_agent';

export interface HostConfigEntry {
  id: string;
  name: string;
  kind: HostKind;
  endpoint: string; // 'local' | 'http://host:2375' | 'https://...' | 'http://agent:8080'
  token?: string;
  addedAt: string;
}

export interface HostHealthStatus {
  id: string;
  name: string;
  kind: HostKind;
  endpoint: string;
  connected: boolean;
  containerCount: number;
  dockerVersion?: string;
  hostname?: string;
  error?: string;
}

export type AlertKind = 'event' | 'metric' | 'log';

export interface AlertRule {
  id: string;
  name: string;
  kind: AlertKind;
  enabled: boolean;
  containerFilter: string; // '*' or substring/name
  expression: string;
  windowSeconds: number;
  cooldownSeconds: number;
  triggeredCount: number;
  lastTriggeredAt?: number;
}

export type DestinationKind = 'webhook' | 'discord' | 'slack' | 'ntfy';

export interface AlertDestination {
  id: string;
  name: string;
  kind: DestinationKind;
  url: string;
  enabled: boolean;
  createdAt: string;
}

export interface AlertTriggerEvent {
  id: string;
  ruleId: string;
  ruleName: string;
  containerName: string;
  summary: string;
  timestamp: number;
}

export interface PruneScheduleConfig {
  enabled: boolean;
  cadence: 'daily' | 'weekly';
  hour: number; // 0..23 local hour
  includeDanglingImages: boolean;
  includeStoppedContainers: boolean;
  includeBuildCache: boolean;
  lastRunAt?: number;
  lastReclaimedBytes?: number;
}

export interface UpdateScheduleConfig {
  enabled: boolean;
  cadence: 'daily' | 'weekly';
  hour: number;
  scope: 'wrenchler_only' | 'labelled' | 'all_open_source';
  lastRunAt?: number;
  lastUpdatedCount?: number;
}

export interface WrenchlerInstanceConfig {
  security: SecuritySettings;
  hosts: HostConfigEntry[];
  alerts: AlertRule[];
  destinations: AlertDestination[];
  pruneSchedule: PruneScheduleConfig;
  updateSchedule: UpdateScheduleConfig;
}

export interface SqlQueryResponse {
  columns: string[];
  rows: Array<Record<string, unknown>>;
  rowCount: number;
  scannedLogs: number;
  elapsedMs: number;
}
