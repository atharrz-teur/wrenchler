import Dockerode from 'dockerode';
import type {
  ContainerDetail,
  ContainerMount,
  ContainerNetworkAttachment,
  ContainerPort,
  ContainerState,
  ContainerStats,
  ContainerSummary,
  ContainerUpdateInfo,
  DockerDiskUsageReport,
  DockerNetworkInfo,
  LogEntry,
  NetworkMapGraph,
  StorageCategory,
  StorageExplorerItem,
} from '../../shared/types.js';
import { checkImageUpdate, updateContainerInPlace } from './imageUpdater.js';
import { demuxDockerStream, parseRawLogLine } from './logParser.js';
import { buildNetworkMapGraph } from './networkMapper.js';

interface CachedNetSample {
  rxBytes: number;
  txBytes: number;
  blockReadBytes: number;
  blockWriteBytes: number;
  timestamp: number;
}

const EMPTY_STATS: ContainerStats = {
  cpuPercent: 0,
  memoryUsageBytes: 0,
  memoryLimitBytes: 0,
  memoryPercent: 0,
  netRxBytes: 0,
  netTxBytes: 0,
  netRxRateBps: 0,
  netTxRateBps: 0,
  blockReadBytes: 0,
  blockWriteBytes: 0,
  pids: 0,
  timestamp: Date.now(),
};

const UPDATE_CACHE_TTL_MS = 180_000;

function normalizeState(raw?: string): ContainerState {
  const s = (raw ?? 'created').toLowerCase();
  if (s === 'running' || s === 'paused' || s === 'exited' || s === 'restarting' || s === 'dead') {
    return s;
  }
  return 'created';
}

export class DockerService {
  private docker: Dockerode;
  private dockerAvailable = false;
  private statsCache = new Map<string, ContainerStats>();
  private netSampleCache = new Map<string, CachedNetSample>();
  private updateCache = new Map<string, ContainerUpdateInfo>();
  private lastProbeAt = 0;
  private cachedDockerVersion: string | null = null;

  constructor(dockerOptions?: Dockerode.DockerOptions) {
    this.docker = new Dockerode(dockerOptions);
    void this.probeDocker();
  }

  getDockerClient(): Dockerode {
    return this.docker;
  }

  async probeDocker(): Promise<boolean> {
    const now = Date.now();
    if (now - this.lastProbeAt < 4000) {
      return this.dockerAvailable;
    }
    this.lastProbeAt = now;

    try {
      await Promise.race([
        this.docker.ping(),
        new Promise((_, reject) => setTimeout(() => reject(new Error('Docker ping timeout')), 1200)),
      ]);
      this.dockerAvailable = true;
    } catch {
      this.dockerAvailable = false;
    }
    return this.dockerAvailable;
  }

  async isConnected(): Promise<boolean> {
    return this.probeDocker();
  }

  async getDockerVersion(): Promise<string | undefined> {
    if (!(await this.probeDocker())) return undefined;
    if (this.cachedDockerVersion) return this.cachedDockerVersion;
    try {
      const v = await this.docker.version();
      this.cachedDockerVersion = v.Version;
      return v.Version;
    } catch {
      return undefined;
    }
  }

  private async fetchContainerStats(id: string, state: ContainerState): Promise<ContainerStats> {
    if (state !== 'running') {
      return { ...EMPTY_STATS, timestamp: Date.now() };
    }
    const cached = this.statsCache.get(id);
    if (cached && Date.now() - cached.timestamp < 2400) {
      return cached;
    }
    try {
      const raw = (await this.docker.getContainer(id).stats({ stream: false })) as unknown as {
        cpu_stats?: {
          cpu_usage?: { total_usage?: number; percpu_usage?: number[] };
          system_cpu_usage?: number;
          online_cpus?: number;
        };
        precpu_stats?: {
          cpu_usage?: { total_usage?: number };
          system_cpu_usage?: number;
        };
        memory_stats?: {
          usage?: number;
          limit?: number;
          stats?: Record<string, number>;
        };
        networks?: Record<string, { rx_bytes?: number; tx_bytes?: number }>;
        blkio_stats?: {
          io_service_bytes_recursive?: Array<{ op?: string; value?: number }>;
        };
        pids_stats?: { current?: number };
      };

      const cpuDelta =
        (raw.cpu_stats?.cpu_usage?.total_usage ?? 0) - (raw.precpu_stats?.cpu_usage?.total_usage ?? 0);
      const sysDelta = (raw.cpu_stats?.system_cpu_usage ?? 0) - (raw.precpu_stats?.system_cpu_usage ?? 0);
      const onlineCpus =
        raw.cpu_stats?.online_cpus ?? raw.cpu_stats?.cpu_usage?.percpu_usage?.length ?? 1;
      const cpuPercent =
        sysDelta > 0 && cpuDelta > 0
          ? Number(((cpuDelta / sysDelta) * onlineCpus * 100).toFixed(1))
          : 0;

      const cacheMem = raw.memory_stats?.stats?.inactive_file ?? raw.memory_stats?.stats?.cache ?? 0;
      const memUsed = Math.max(0, (raw.memory_stats?.usage ?? 0) - cacheMem);
      const memLimit = raw.memory_stats?.limit ?? 0;
      const memPercent = memLimit > 0 ? Number(((memUsed / memLimit) * 100).toFixed(1)) : 0;

      let rxBytes = 0;
      let txBytes = 0;
      for (const iface of Object.values(raw.networks ?? {})) {
        rxBytes += iface.rx_bytes ?? 0;
        txBytes += iface.tx_bytes ?? 0;
      }

      const now = Date.now();
      const prevNet = this.netSampleCache.get(id);
      let netRxRateBps = 0;
      let netTxRateBps = 0;
      if (prevNet && now > prevNet.timestamp) {
        const dtSec = (now - prevNet.timestamp) / 1000;
        netRxRateBps = Math.max(0, Math.round((rxBytes - prevNet.rxBytes) / dtSec));
        netTxRateBps = Math.max(0, Math.round((txBytes - prevNet.txBytes) / dtSec));
      }

      let blockReadBytes = 0;
      let blockWriteBytes = 0;
      for (const item of raw.blkio_stats?.io_service_bytes_recursive ?? []) {
        const op = (item.op ?? '').toLowerCase();
        if (op === 'read') blockReadBytes += item.value ?? 0;
        if (op === 'write') blockWriteBytes += item.value ?? 0;
      }

      let blockReadRateBps = 0;
      let blockWriteRateBps = 0;
      if (prevNet && now > prevNet.timestamp) {
        const dtSec = (now - prevNet.timestamp) / 1000;
        blockReadRateBps = Math.max(0, Math.round((blockReadBytes - prevNet.blockReadBytes) / dtSec));
        blockWriteRateBps = Math.max(0, Math.round((blockWriteBytes - prevNet.blockWriteBytes) / dtSec));
      }
      this.netSampleCache.set(id, {
        rxBytes,
        txBytes,
        blockReadBytes,
        blockWriteBytes,
        timestamp: now,
      });

      const stats: ContainerStats = {
        cpuPercent,
        memoryUsageBytes: memUsed,
        memoryLimitBytes: memLimit,
        memoryPercent: memPercent,
        netRxBytes: rxBytes,
        netTxBytes: txBytes,
        netRxRateBps,
        netTxRateBps,
        blockReadBytes,
        blockWriteBytes,
        blockReadRateBps,
        blockWriteRateBps,
        pids: raw.pids_stats?.current ?? 0,
        timestamp: now,
      };
      this.statsCache.set(id, stats);
      return stats;
    } catch {
      return this.statsCache.get(id) ?? { ...EMPTY_STATS, timestamp: Date.now() };
    }
  }

  async listContainers(): Promise<{ dockerConnected: boolean; containers: ContainerSummary[] }> {
    if (!(await this.probeDocker())) {
      return { dockerConnected: false, containers: [] };
    }

    const list = await this.docker.listContainers({ all: true, size: true });
    const summaries = await Promise.all(
      list.map(async (c): Promise<ContainerSummary> => {
        const state = normalizeState(c.State);
        const stats = await this.fetchContainerStats(c.Id, state);
        const name = (c.Names[0] ?? c.Id.slice(0, 12)).replace(/^\//, '');
        const ports: ContainerPort[] = (c.Ports ?? []).map((p) => ({
          ip: p.IP,
          privatePort: p.PrivatePort,
          publicPort: p.PublicPort,
          type: p.Type,
        }));
        const networks = Object.keys(c.NetworkSettings?.Networks ?? {});
        const rawWithSizes = c as unknown as {
          SizeRw?: number;
          SizeRootFs?: number;
          Mounts?: Array<{ Type?: string }>;
        };
        const hasNamedVolume = (rawWithSizes.Mounts ?? []).some((m) => m.Type === 'volume');
        return {
          id: c.Id,
          shortId: c.Id.slice(0, 12),
          name,
          image: c.Image,
          state,
          status: c.Status,
          health: c.Status.includes('(healthy)')
            ? 'healthy'
            : c.Status.includes('(unhealthy)')
              ? 'unhealthy'
              : c.Status.includes('(starting)')
                ? 'starting'
                : 'none',
          created: c.Created,
          restartCount: 0,
          stack: c.Labels?.['com.docker.compose.project'],
          service: c.Labels?.['com.docker.compose.service'],
          hasNamedVolume,
          diskRwBytes: rawWithSizes.SizeRw ?? 0,
          diskRootFsBytes: rawWithSizes.SizeRootFs ?? 0,
          ports,
          networks,
          stats,
        };
      })
    );

    return { dockerConnected: true, containers: summaries };
  }

  async getContainerDetail(
    id: string,
    includeStats = true
  ): Promise<{ dockerConnected: boolean; detail: ContainerDetail | null }> {
    if (!(await this.probeDocker())) {
      return { dockerConnected: false, detail: null };
    }

    try {
      const inspected = await this.docker.getContainer(id).inspect();
      const state = normalizeState(inspected.State?.Status);
      const stats = includeStats
        ? await this.fetchContainerStats(inspected.Id, state)
        : (this.statsCache.get(inspected.Id) ?? { ...EMPTY_STATS, timestamp: Date.now() });
      const ports: ContainerPort[] = [];
      for (const [portKey, bindings] of Object.entries(inspected.NetworkSettings?.Ports ?? {})) {
        const [privStr, proto] = portKey.split('/');
        const privatePort = Number(privStr) || 0;
        if (!bindings || bindings.length === 0) {
          ports.push({ privatePort, type: proto ?? 'tcp' });
        } else {
          for (const b of bindings) {
            ports.push({
              ip: b.HostIp || '0.0.0.0',
              privatePort,
              publicPort: Number(b.HostPort) || undefined,
              type: proto ?? 'tcp',
            });
          }
        }
      }

      const networkDetails: ContainerNetworkAttachment[] = Object.entries(
        inspected.NetworkSettings?.Networks ?? {}
      ).map(([networkName, cfg]) => ({
        networkId: cfg.NetworkID ?? networkName,
        networkName,
        ipAddress: cfg.IPAddress ?? '',
        gateway: cfg.Gateway ?? '',
        macAddress: cfg.MacAddress ?? '',
        aliases: cfg.Aliases ?? [],
      }));

      const mounts: ContainerMount[] = (inspected.Mounts ?? []).map((m) => ({
        type: m.Type ?? 'bind',
        source: m.Source ?? '',
        destination: m.Destination ?? '',
        mode: m.Mode ?? '',
        rw: Boolean(m.RW),
      }));

      const detail: ContainerDetail = {
        id: inspected.Id,
        shortId: inspected.Id.slice(0, 12),
        name: inspected.Name.replace(/^\//, ''),
        image: inspected.Config?.Image ?? '',
        state,
        status: inspected.State?.Status ?? 'unknown',
        health: (inspected.State?.Health?.Status as ContainerDetail['health']) ?? 'none',
        created: Math.floor(new Date(inspected.Created).getTime() / 1000),
        startedAt: inspected.State?.StartedAt,
        restartCount: inspected.RestartCount ?? 0,
        stack: inspected.Config?.Labels?.['com.docker.compose.project'],
        service: inspected.Config?.Labels?.['com.docker.compose.service'],
        hasNamedVolume: mounts.some((m) => m.type === 'volume'),
        ports,
        networks: networkDetails.map((n) => n.networkName),
        stats,
        command: (inspected.Config?.Cmd ?? []).join(' '),
        entrypoint: Array.isArray(inspected.Config?.Entrypoint)
          ? inspected.Config.Entrypoint
          : inspected.Config?.Entrypoint
            ? [inspected.Config.Entrypoint]
            : [],
        env: inspected.Config?.Env ?? [],
        labels: inspected.Config?.Labels ?? {},
        mounts,
        networkDetails,
      };
      return { dockerConnected: true, detail };
    } catch {
      return { dockerConnected: true, detail: null };
    }
  }

  async performAction(
    id: string,
    action: 'start' | 'stop' | 'restart'
  ): Promise<{ dockerConnected: boolean; detail: ContainerDetail | null }> {
    if (!(await this.probeDocker())) {
      throw new Error('Docker daemon is not connected');
    }

    const container = this.docker.getContainer(id);
    if (action === 'start') await container.start();
    if (action === 'stop') await container.stop();
    if (action === 'restart') await container.restart();
    return this.getContainerDetail(id);
  }

  async execCommand(id: string, command: string): Promise<{ output: string; exitCode: number }> {
    if (!(await this.probeDocker())) {
      throw new Error('Docker daemon is not connected');
    }

    const container = this.docker.getContainer(id);
    const exec = await container.exec({
      Cmd: ['sh', '-c', command],
      AttachStdout: true,
      AttachStderr: true,
    });
    const stream = await exec.start({ hijack: true, stdin: false });

    const chunks: Buffer[] = [];
    await new Promise<void>((resolve, reject) => {
      stream.on('data', (chunk: Buffer) => chunks.push(chunk));
      stream.on('end', () => resolve());
      stream.on('error', (err: Error) => reject(err));
    });

    const combined = Buffer.concat(chunks);
    const { frames } = demuxDockerStream(combined, Buffer.alloc(0));
    const output = frames.map((f) => f.text).join('');
    const info = await exec.inspect();
    return {
      output,
      exitCode: info.ExitCode ?? 0,
    };
  }

  async subscribeLogs(
    containerId: string,
    tail: number,
    onLog: (entry: LogEntry) => void,
    onError?: (err: Error) => void
  ): Promise<() => void> {
    if (!(await this.probeDocker())) {
      onError?.(new Error('Docker daemon is not connected'));
      return () => {};
    }

    try {
      const container = this.docker.getContainer(containerId);
      const info = await container.inspect();
      const name = info.Name.replace(/^\//, '');
      const stream = (await container.logs({
        follow: true,
        stdout: true,
        stderr: true,
        tail,
        timestamps: true,
      })) as unknown as NodeJS.ReadableStream & { destroy?: () => void };

      let remainder: Buffer = Buffer.alloc(0);
      let lineCarry = '';
      let active = true;

      stream.on('data', (chunk: Buffer | string) => {
        if (!active) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        const { frames, nextRemainder } = demuxDockerStream(buf, remainder);
        remainder = nextRemainder;

        for (const frame of frames) {
          const combined = lineCarry + frame.text;
          const lines = combined.split('\n');
          lineCarry = lines.pop() ?? '';
          for (const line of lines) {
            if (!line.trim()) continue;
            onLog(parseRawLogLine(containerId, name, line, frame.stream));
          }
        }
      });

      stream.on('error', (err: Error) => {
        if (active && onError) onError(err);
      });

      return () => {
        active = false;
        stream.destroy?.();
      };
    } catch (err) {
      if (onError) onError(err as Error);
      return () => {};
    }
  }

  async getLogsRange(
    containerId: string,
    opts: { since?: number; until?: number; tail?: number }
  ): Promise<LogEntry[]> {
    if (!(await this.probeDocker())) return [];
    const container = this.docker.getContainer(containerId);
    const info = await container.inspect();
    const name = info.Name.replace(/^\//, '');
    const isTty = Boolean(info.Config?.Tty);

    const logOpts: Dockerode.ContainerLogsOptions & { follow: false } = {
      follow: false,
      stdout: true,
      stderr: true,
      timestamps: true,
      tail: opts.tail ?? (opts.since ? 2000 : 300),
      ...(opts.since && opts.since > 0 ? { since: Math.floor(opts.since) } : {}),
      ...(opts.until && opts.until > 0 ? { until: Math.floor(opts.until) } : {}),
    };

    const raw = (await container.logs(logOpts)) as unknown as Buffer | string;
    const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    const entries: LogEntry[] = [];

    if (isTty) {
      const text = buf.toString('utf8');
      for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        entries.push(parseRawLogLine(containerId, name, line, 'stdout'));
      }
      return entries;
    }

    const { frames } = demuxDockerStream(buf, Buffer.alloc(0));
    let carry = '';
    for (const frame of frames) {
      const combined = carry + frame.text;
      const lines = combined.split('\n');
      carry = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        entries.push(parseRawLogLine(containerId, name, line, frame.stream));
      }
    }
    if (carry.trim()) {
      entries.push(parseRawLogLine(containerId, name, carry, 'stdout'));
    }
    return entries;
  }

  async getRecentLogsMulti(containerIds: string[], tailPerContainer = 120): Promise<LogEntry[]> {
    const batches = await Promise.all(
      containerIds.map((id) =>
        this.getLogsRange(id, { tail: tailPerContainer }).catch(() => [] as LogEntry[])
      )
    );
    const merged = batches.flat();
    merged.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
    return merged;
  }

  async openPtySession(
    containerId: string,
    mode: 'shell' | 'attach',
    shellCmd = '/bin/sh'
  ): Promise<{
    stream: NodeJS.ReadWriteStream & { destroy?: () => void };
    resize: (cols: number, rows: number) => Promise<void>;
    isTty: boolean;
  }> {
    if (!(await this.probeDocker())) {
      throw new Error('Docker daemon is not connected');
    }
    const container = this.docker.getContainer(containerId);
    const info = await container.inspect();

    if (mode === 'attach') {
      const stream = (await container.attach({
        stream: true,
        stdin: true,
        stdout: true,
        stderr: true,
      })) as unknown as NodeJS.ReadWriteStream & { destroy?: () => void };
      return {
        stream,
        isTty: Boolean(info.Config?.Tty),
        resize: async (cols: number, rows: number) => {
          if (info.Config?.Tty) {
            await container.resize({ w: cols, h: rows }).catch(() => {});
          }
        },
      };
    }

    const exec = await container.exec({
      Cmd: [shellCmd],
      AttachStdin: true,
      AttachStdout: true,
      AttachStderr: true,
      Tty: true,
      Env: ['TERM=xterm-256color'],
    });
    const stream = (await exec.start({
      hijack: true,
      stdin: true,
      Tty: true,
    })) as unknown as NodeJS.ReadWriteStream & { destroy?: () => void };
    return {
      stream,
      isTty: true,
      resize: async (cols: number, rows: number) => {
        await exec.resize({ w: cols, h: rows }).catch(() => {});
      },
    };
  }

  async getNetworkMap(): Promise<NetworkMapGraph> {
    if (!(await this.probeDocker())) {
      return {
        dockerConnected: false,
        generatedAt: Date.now(),
        networks: [],
        containers: [],
        edges: [],
        peerLinks: [],
      };
    }

    const [rawNetworks, listResult] = await Promise.all([
      this.docker.listNetworks(),
      this.listContainers(),
    ]);

    const details = (
      await Promise.all(listResult.containers.map((c) => this.getContainerDetail(c.id, false)))
    )
      .map((r) => r.detail)
      .filter((d): d is ContainerDetail => d !== null);

    const networks: DockerNetworkInfo[] = rawNetworks
      .filter((n) => n.Name !== 'none' || Object.keys(n.Containers ?? {}).length > 0)
      .map((n) => {
        const ipamCfg = n.IPAM?.Config?.[0];
        return {
          id: n.Id,
          shortId: n.Id.slice(0, 12),
          name: n.Name,
          driver: n.Driver,
          scope: n.Scope,
          internal: Boolean(n.Internal),
          attachable: Boolean(n.Attachable),
          enableIPv6: Boolean(n.EnableIPv6),
          subnet: ipamCfg?.Subnet ?? 'auto',
          gateway: ipamCfg?.Gateway ?? '—',
          created: n.Created ?? new Date().toISOString(),
          containerIds: Object.keys(n.Containers ?? {}),
        };
      });

    return buildNetworkMapGraph(true, networks, details);
  }

  async checkContainerUpdates(forceRefresh = false): Promise<ContainerUpdateInfo[]> {
    if (!(await this.probeDocker())) return [];
    const list = await this.docker.listContainers({ all: true });
    const now = Date.now();

    return Promise.all(
      list.map(async (c) => {
        const cached = this.updateCache.get(c.Id);
        if (
          !forceRefresh &&
          cached &&
          cached.image === c.Image &&
          now - cached.checkedAt < UPDATE_CACHE_TTL_MS
        ) {
          return cached;
        }
        const info = await checkImageUpdate(this.docker, c.Id, c.Image);
        this.updateCache.set(c.Id, info);
        return info;
      })
    );
  }

  async checkSingleContainerUpdate(id: string): Promise<ContainerUpdateInfo> {
    if (!(await this.probeDocker())) {
      throw new Error('Docker daemon is not connected');
    }
    const inspected = await this.docker.getContainer(id).inspect();
    const imageName = inspected.Config?.Image ?? '';
    const info = await checkImageUpdate(this.docker, inspected.Id, imageName);
    this.updateCache.set(inspected.Id, info);
    return info;
  }

  async updateContainer(id: string): Promise<{ updatedContainerId: string; image: string; rolledBack: boolean }> {
    if (!(await this.probeDocker())) {
      throw new Error('Docker daemon is not connected');
    }
    const result = await updateContainerInPlace(this.docker, id);
    this.updateCache.delete(id);
    return result;
  }

  async getDiskUsageReport(): Promise<DockerDiskUsageReport> {
    if (!(await this.probeDocker())) {
      return {
        dockerConnected: false,
        generatedAt: Date.now(),
        totalBytes: 0,
        reclaimableBytes: 0,
        categories: {
          images: { totalBytes: 0, reclaimableBytes: 0, count: 0, junkCount: 0 },
          containers: { totalBytes: 0, reclaimableBytes: 0, count: 0, junkCount: 0 },
          volumes: { totalBytes: 0, reclaimableBytes: 0, count: 0, junkCount: 0 },
          build_cache: { totalBytes: 0, reclaimableBytes: 0, count: 0, junkCount: 0 },
        },
        items: [],
      };
    }

    const df = (await this.docker.df()) as unknown as RawDockerDfPayload;
    return buildDiskUsageReport(df);
  }

  async pruneStorage(
    target: 'all' | 'dangling_images' | StorageCategory,
    itemId?: string
  ): Promise<{ reclaimedBytes: number; deletedCount: number }> {
    if (!(await this.probeDocker())) {
      throw new Error('Docker daemon is not connected');
    }

    let reclaimedBytes = 0;
    let deletedCount = 0;

    if (itemId) {
      if (target === 'images' || target === 'dangling_images') {
        await this.docker.getImage(itemId).remove({ force: false });
        deletedCount = 1;
      } else if (target === 'containers') {
        await this.docker.getContainer(itemId).remove({ force: false });
        deletedCount = 1;
      } else if (target === 'volumes') {
        await this.docker.getVolume(itemId).remove();
        deletedCount = 1;
      } else if (target === 'build_cache') {
        const res = await new Promise<{ SpaceReclaimed?: number; CachesDeleted?: string[] }>(
          (resolve, reject) => {
            this.docker.modem.dial(
              {
                path: '/build/prune?',
                method: 'POST',
                options: { filters: { id: [itemId] } },
                statusCodes: { 200: true, 400: 'bad parameter', 500: 'server error' },
              },
              (err: Error | null, data: unknown) => {
                if (err) reject(err);
                else resolve((data as { SpaceReclaimed?: number; CachesDeleted?: string[] }) ?? {});
              }
            );
          }
        );
        reclaimedBytes = res.SpaceReclaimed ?? 0;
        deletedCount = res.CachesDeleted?.length ?? 1;
      }
      return { reclaimedBytes, deletedCount };
    }

    if (target === 'all' || target === 'containers') {
      const res = (await this.docker.pruneContainers()) as unknown as {
        SpaceReclaimed?: number;
        ContainersDeleted?: string[];
      };
      reclaimedBytes += res.SpaceReclaimed ?? 0;
      deletedCount += res.ContainersDeleted?.length ?? 0;
    }
    if (target === 'all' || target === 'dangling_images' || target === 'images') {
      const danglingOnly = target === 'dangling_images';
      const res = (await this.docker.pruneImages({
        filters: { dangling: [danglingOnly ? 'true' : 'false'] },
      })) as unknown as { SpaceReclaimed?: number; ImagesDeleted?: unknown[] };
      reclaimedBytes += res.SpaceReclaimed ?? 0;
      deletedCount += res.ImagesDeleted?.length ?? 0;
    }
    if (target === 'all' || target === 'volumes') {
      const res = (await this.docker.pruneVolumes()) as unknown as {
        SpaceReclaimed?: number;
        VolumesDeleted?: string[];
      };
      reclaimedBytes += res.SpaceReclaimed ?? 0;
      deletedCount += res.VolumesDeleted?.length ?? 0;
    }
    if (target === 'all' || target === 'build_cache') {
      const res = (await this.docker.pruneBuilder()) as unknown as {
        SpaceReclaimed?: number;
        CachesDeleted?: string[];
      };
      reclaimedBytes += res.SpaceReclaimed ?? 0;
      deletedCount += res.CachesDeleted?.length ?? 0;
    }

    return { reclaimedBytes, deletedCount };
  }
}

export interface RawDockerDfPayload {
  Images?: Array<{
    Id: string;
    RepoTags?: string[] | null;
    Created: number;
    Size: number;
    SharedSize?: number;
    Containers: number;
  }>;
  Containers?: Array<{
    Id: string;
    Names?: string[];
    Image: string;
    State?: string;
    Status?: string;
    Created: number;
    SizeRw?: number;
    SizeRootFs?: number;
  }>;
  Volumes?: Array<{
    Name: string;
    Driver: string;
    Mountpoint: string;
    CreatedAt?: string;
    UsageData?: { Size?: number; RefCount?: number };
  }>;
  BuildCache?: Array<{
    ID: string;
    Type?: string;
    Description?: string;
    InUse?: boolean;
    Shared?: boolean;
    Size?: number;
    CreatedAt?: string;
    LastUsedAt?: string;
    UsageCount?: number;
  }>;
}

/**
 * Converts raw Docker Engine `/system/df` output into a categorized reclaimable report.
 * Build cache entries that are actively building (`InUse`) or backing existing image layers
 * (`Shared`) are classified as in-use rather than reclaimable junk, matching `docker system df`.
 */
export function buildDiskUsageReport(df: RawDockerDfPayload): DockerDiskUsageReport {
  const items: StorageExplorerItem[] = [];

  for (const img of df.Images ?? []) {
    const tags = (img.RepoTags ?? []).filter((t) => t && t !== '<none>:<none>');
    const name = tags[0] ?? '<none>:<none>';
    const inUse = (img.Containers ?? 0) > 0;
    const sizeBytes = Math.max(0, img.Size ?? 0);
    const sharedBytes = Math.max(0, img.SharedSize ?? 0);
    const uniqueSize = Math.max(0, sizeBytes - sharedBytes);
    const reclaimable = !inUse;
    const isDangling = tags.length === 0;
    items.push({
      id: img.Id,
      category: 'images',
      name,
      pathOrRef: img.Id.replace('sha256:', '').slice(0, 16),
      sizeBytes,
      reclaimableBytes: reclaimable ? (sharedBytes > 0 ? uniqueSize : sizeBytes) : 0,
      sharedBytes,
      inUse,
      reclaimable,
      reason: inUse
        ? `Active image (${img.Containers} container${img.Containers === 1 ? '' : 's'})`
        : isDangling
          ? 'Dangling untagged image (<none>:<none>)'
          : 'Unused tagged image (0 containers)',
      createdAt: new Date((img.Created ?? 0) * 1000).toISOString(),
      meta: { containers: img.Containers ?? 0, dangling: isDangling },
    });
  }

  for (const c of df.Containers ?? []) {
    const name = (c.Names?.[0] ?? c.Id.slice(0, 12)).replace(/^\//, '');
    const state = normalizeState(c.State);
    const inUse = state === 'running';
    const rwSize = Math.max(0, c.SizeRw ?? 0);
    items.push({
      id: c.Id,
      category: 'containers',
      name,
      pathOrRef: `/var/lib/docker/containers/${c.Id.slice(0, 12)}`,
      sizeBytes: rwSize,
      reclaimableBytes: inUse ? 0 : rwSize,
      sharedBytes: Math.max(0, (c.SizeRootFs ?? 0) - rwSize),
      inUse,
      reclaimable: !inUse,
      reason: inUse
        ? `Running container RW layer (${c.Status ?? 'Up'})`
        : `Stopped container RW layer (${c.Status ?? state})`,
      createdAt: new Date((c.Created ?? 0) * 1000).toISOString(),
      meta: { state, image: c.Image, rootFsBytes: c.SizeRootFs ?? 0 },
    });
  }

  for (const v of df.Volumes ?? []) {
    const refCount = v.UsageData?.RefCount ?? 0;
    const sizeBytes = Math.max(0, v.UsageData?.Size ?? 0);
    const inUse = refCount > 0;
    items.push({
      id: v.Name,
      category: 'volumes',
      name: v.Name,
      pathOrRef: v.Mountpoint || `/var/lib/docker/volumes/${v.Name}`,
      sizeBytes,
      reclaimableBytes: inUse ? 0 : sizeBytes,
      sharedBytes: 0,
      inUse,
      reclaimable: !inUse,
      reason: inUse
        ? `Mounted volume (${refCount} container ref${refCount === 1 ? '' : 's'})`
        : 'Orphaned volume (0 container mounts)',
      createdAt: v.CreatedAt ?? new Date().toISOString(),
      meta: { driver: v.Driver, refCount },
    });
  }

  for (const bc of df.BuildCache ?? []) {
    const activeBuild = Boolean(bc.InUse);
    const shared = Boolean(bc.Shared);
    const inUse = activeBuild || shared;
    const sizeBytes = Math.max(0, bc.Size ?? 0);
    items.push({
      id: bc.ID,
      category: 'build_cache',
      name: bc.Description?.trim() || `${bc.Type ?? 'cache'} (${bc.ID.slice(0, 10)})`,
      pathOrRef: `buildkit://${bc.ID.slice(0, 14)}`,
      sizeBytes,
      reclaimableBytes: inUse ? 0 : sizeBytes,
      sharedBytes: shared ? sizeBytes : 0,
      inUse,
      reclaimable: !inUse,
      reason: activeBuild
        ? `Active build cache (${bc.Type ?? 'regular'})`
        : shared
          ? `Shared with active image layers (${bc.Type ?? 'regular'})`
          : `Reclaimable ${bc.Type ?? 'regular'} build cache`,
      createdAt: bc.CreatedAt ?? new Date().toISOString(),
      lastUsedAt: bc.LastUsedAt,
      meta: { type: bc.Type ?? 'regular', shared, usageCount: bc.UsageCount ?? 0 },
    });
  }

  const categories: DockerDiskUsageReport['categories'] = {
    images: { totalBytes: 0, reclaimableBytes: 0, count: 0, junkCount: 0 },
    containers: { totalBytes: 0, reclaimableBytes: 0, count: 0, junkCount: 0 },
    volumes: { totalBytes: 0, reclaimableBytes: 0, count: 0, junkCount: 0 },
    build_cache: { totalBytes: 0, reclaimableBytes: 0, count: 0, junkCount: 0 },
  };

  let totalBytes = 0;
  let reclaimableBytes = 0;
  for (const item of items) {
    const cat = categories[item.category];
    cat.totalBytes += item.sizeBytes;
    cat.reclaimableBytes += item.reclaimableBytes;
    cat.count += 1;
    if (item.reclaimable) cat.junkCount += 1;
    totalBytes += item.sizeBytes;
    reclaimableBytes += item.reclaimableBytes;
  }

  return {
    dockerConnected: true,
    generatedAt: Date.now(),
    totalBytes,
    reclaimableBytes,
    categories,
    items,
  };
}
