import type {
  ContainerSummary,
  DeviceTelemetry,
  DockerDiskUsageReport,
} from '../../../shared/types';

export interface DockerOverviewMetrics {
  runningCount: number;
  cores: number;
  dockerCpuPercent: number;
  dockerMemBytes: number;
  hostMemTotalBytes: number;
  dockerMemPercent: number;
  dockerDiskBytes: number;
  hostDiskTotalBytes: number;
  dockerDiskPercent: number;
}

export function formatMemoryGb(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0.00 GB';
  const gb = bytes / (1024 * 1024 * 1024);
  return `${gb >= 10 ? gb.toFixed(1) : gb.toFixed(2)} GB`;
}

/**
 * Computes Docker-only resource percentages relative to host capacity
 * (CPU cores, RAM, and primary host storage) without mixing non-Docker OS usage.
 */
export function computeDockerOverviewMetrics(
  containers: ContainerSummary[],
  telemetry: DeviceTelemetry | null,
  diskReport: DockerDiskUsageReport | null
): DockerOverviewMetrics {
  const running = containers.filter((c) => c.state === 'running');
  const cores = Math.max(1, telemetry?.cpu.cores ?? 4);

  // Per-container cpuPercent follows `docker stats` scaling (up to cores * 100%).
  const rawCpuSum = running.reduce((sum, c) => sum + (c.stats.cpuPercent || 0), 0);
  const dockerCpuPercent = Math.min(100, Math.max(0, rawCpuSum / cores));

  const dockerMemBytes = running.reduce((sum, c) => sum + (c.stats.memoryUsageBytes || 0), 0);
  const fallbackMemLimit = running.reduce(
    (max, c) => Math.max(max, c.stats.memoryLimitBytes || 0),
    0
  );
  const hostMemTotalBytes = Math.max(
    1,
    telemetry?.memory.totalBytes || fallbackMemLimit || dockerMemBytes || 1
  );
  const dockerMemPercent = Math.min(100, Math.max(0, (dockerMemBytes / hostMemTotalBytes) * 100));

  let dockerDiskBytes = 0;
  if (diskReport) {
    const sharedBuildCacheBytes = diskReport.items
      .filter((i) => i.category === 'build_cache')
      .reduce((sum, i) => sum + (i.sharedBytes || 0), 0);
    const unsharedBuildCacheBytes = Math.max(
      0,
      diskReport.categories.build_cache.totalBytes - sharedBuildCacheBytes
    );
    dockerDiskBytes =
      diskReport.categories.images.totalBytes +
      diskReport.categories.containers.totalBytes +
      diskReport.categories.volumes.totalBytes +
      unsharedBuildCacheBytes;
  }

  const hostDiskTotalBytes = telemetry?.disks[0]?.totalBytes ?? 0;
  const dockerDiskPercent =
    hostDiskTotalBytes > 0
      ? Math.min(100, Math.max(0, (dockerDiskBytes / hostDiskTotalBytes) * 100))
      : 0;

  return {
    runningCount: running.length,
    cores,
    dockerCpuPercent,
    dockerMemBytes,
    hostMemTotalBytes,
    dockerMemPercent,
    dockerDiskBytes,
    hostDiskTotalBytes,
    dockerDiskPercent,
  };
}
