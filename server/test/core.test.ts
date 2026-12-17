import assert from 'node:assert/strict';
import test from 'node:test';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import type { ContainerDetail, DockerNetworkInfo, LogEntry } from '../../shared/types.js';
import { ConfigStore } from '../src/configStore.js';
import { buildDiskUsageReport } from '../src/dockerService.js';
import { isPublicRegistryHost, parseImageReference } from '../src/imageUpdater.js';
import { demuxDockerStream, parseRawLogLine } from '../src/logParser.js';
import { buildNetworkMapGraph, extractContainerPeerLinks } from '../src/networkMapper.js';
import { runLogSqlQuery } from '../src/sqlEngine.js';
import { computeDockerOverviewMetrics, formatMemoryGb } from '../../web/src/utils/dockerMetrics.js';

function makeDockerFrame(streamType: 1 | 2, text: string): Buffer {
  const payload = Buffer.from(text, 'utf8');
  const header = Buffer.alloc(8);
  header[0] = streamType;
  header.writeUInt32BE(payload.length, 4);
  return Buffer.concat([header, payload]);
}

function makeContainer(overrides: Partial<ContainerDetail>): ContainerDetail {
  return {
    id: 'c-default',
    shortId: 'cdefault',
    name: 'default',
    image: 'nginx:alpine',
    state: 'running',
    status: 'Up 2 days',
    health: 'healthy',
    created: Math.floor(Date.now() / 1000) - 3600,
    restartCount: 0,
    ports: [],
    networks: ['internal_docker_network'],
    stats: {
      cpuPercent: 1.5,
      memoryUsageBytes: 32_000_000,
      memoryLimitBytes: 512_000_000,
      memoryPercent: 6.2,
      netRxBytes: 100_000,
      netTxBytes: 120_000,
      netRxRateBps: 1024,
      netTxRateBps: 2048,
      blockReadBytes: 0,
      blockWriteBytes: 0,
      pids: 4,
      timestamp: Date.now(),
    },
    command: '',
    entrypoint: [],
    env: [],
    labels: {},
    mounts: [],
    networkDetails: [
      {
        networkId: 'net-1',
        networkName: 'internal_docker_network',
        ipAddress: '172.19.0.5',
        gateway: '172.19.0.1',
        macAddress: '',
        aliases: ['default'],
      },
    ],
    ...overrides,
  };
}

test('demuxDockerStream decodes split multiplexed stdout/stderr frames', () => {
  const frame1 = makeDockerFrame(1, '2026-12-17T07:00:00Z {"level":"info","msg":"ready"}\n');
  const frame2 = makeDockerFrame(2, '2026-12-17T07:00:01Z ERROR upstream timeout\n');
  const joined = Buffer.concat([frame1, frame2]);

  const firstSlice = joined.subarray(0, frame1.length + 10);
  const secondSlice = joined.subarray(frame1.length + 10);

  const part1 = demuxDockerStream(firstSlice, Buffer.alloc(0));
  assert.equal(part1.frames.length, 1);
  assert.equal(part1.frames[0].stream, 'stdout');
  assert.ok(part1.nextRemainder.length > 0);

  const part2 = demuxDockerStream(secondSlice, part1.nextRemainder);
  assert.equal(part2.frames.length, 1);
  assert.equal(part2.frames[0].stream, 'stderr');
  assert.equal(part2.nextRemainder.length, 0);
  assert.match(part2.frames[0].text, /upstream timeout/);
});

test('parseRawLogLine strips ANSI, extracts JSON level, and detects stderr warnings', () => {
  const jsonEntry = parseRawLogLine(
    'abc123456789',
    'api',
    '2026-12-17T07:10:00.000Z \u001b[32m{"level":"error","msg":"db pool exhausted","code":503}\u001b[0m',
    'stdout'
  );
  assert.equal(jsonEntry.level, 'error');
  assert.equal(jsonEntry.message, 'db pool exhausted');
  assert.equal(jsonEntry.json?.code, 503);

  const stderrEntry = parseRawLogLine('abc123456789', 'api', 'slow query detected', 'stderr');
  assert.equal(stderrEntry.level, 'warn');
});

test('buildNetworkMapGraph and extractContainerPeerLinks connect bound compose & env peers', () => {
  const nets: DockerNetworkInfo[] = [
    {
      id: 'net-1',
      shortId: 'net1',
      name: 'internal_docker_network',
      driver: 'bridge',
      scope: 'local',
      internal: false,
      attachable: false,
      enableIPv6: false,
      subnet: '172.19.0.0/16',
      gateway: '172.19.0.1',
      created: new Date().toISOString(),
      containerIds: [],
    },
  ];

  const lb = makeContainer({
    id: 'lb-1',
    shortId: 'lb1',
    name: 'webcapo-loadbalancer',
    stack: 'mandupacapo',
    service: 'loadbalancer',
    labels: {
      'com.docker.compose.project': 'mandupacapo',
      'com.docker.compose.service': 'loadbalancer',
      'com.docker.compose.depends_on': 'app1:service_started:false,app2:service_started:false',
    },
  });
  const app1 = makeContainer({
    id: 'app-1',
    shortId: 'app1',
    name: 'mandupacapo-web-a',
    stack: 'mandupacapo',
    service: 'app1',
    env: ['DB_HOST=mysql_db'],
    labels: { 'com.docker.compose.project': 'mandupacapo', 'com.docker.compose.service': 'app1' },
  });
  const app2 = makeContainer({
    id: 'app-2',
    shortId: 'app2',
    name: 'mandupacapo-web-b',
    stack: 'mandupacapo',
    service: 'app2',
    env: ['DB_HOST=mysql_db'],
    labels: { 'com.docker.compose.project': 'mandupacapo', 'com.docker.compose.service': 'app2' },
  });
  const db = makeContainer({
    id: 'db-1',
    shortId: 'db1',
    name: 'mysql_db',
    stack: 'databases',
    service: 'mysql',
    labels: { 'com.docker.compose.project': 'databases', 'com.docker.compose.service': 'mysql' },
    networkDetails: [
      {
        networkId: 'net-1',
        networkName: 'internal_docker_network',
        ipAddress: '172.19.0.10',
        gateway: '172.19.0.1',
        macAddress: '',
        aliases: ['mysql_db', 'mysql'],
      },
    ],
  });

  const graph = buildNetworkMapGraph(true, nets, [lb, app1, app2, db]);
  assert.equal(graph.dockerConnected, true);
  assert.equal(graph.edges.length, 4);

  const links = extractContainerPeerLinks([lb, app1, app2, db]);
  assert.ok(links.some((l) => l.kind === 'depends_on' && l.sourceId === 'lb-1' && l.targetId === 'app-1'));
  assert.ok(links.some((l) => l.kind === 'depends_on' && l.sourceId === 'lb-1' && l.targetId === 'app-2'));
  assert.ok(links.some((l) => l.kind === 'env_ref' && l.sourceId === 'app-1' && l.targetId === 'db-1'));
});

test('parseImageReference resolves Docker Hub, GHCR, and local image refs accurately', () => {
  const dozzle = parseImageReference('amir20/dozzle:latest');
  assert.equal(dozzle.registry, 'registry-1.docker.io');
  assert.equal(dozzle.repository, 'amir20/dozzle');
  assert.equal(dozzle.tag, 'latest');
  assert.equal(isPublicRegistryHost(dozzle.registry), true);

  const ghcr = parseImageReference('ghcr.io/decolua/9router:v1.2');
  assert.equal(ghcr.registry, 'ghcr.io');
  assert.equal(ghcr.repository, 'decolua/9router');
  assert.equal(ghcr.tag, 'v1.2');
  assert.equal(isPublicRegistryHost(ghcr.registry), true);

  const nginx = parseImageReference('nginx:alpine');
  assert.equal(nginx.registry, 'registry-1.docker.io');
  assert.equal(nginx.repository, 'library/nginx');
  assert.equal(nginx.tag, 'alpine');
  assert.equal(nginx.hasExplicitNamespaceOrRegistry, false);

  const priv = parseImageReference('registry.internal.corp/app/web:prod');
  assert.equal(isPublicRegistryHost(priv.registry), false);
});

test('runLogSqlQuery executes WHERE, GROUP BY, COUNT, ORDER BY, and LIMIT over logs', () => {
  const sampleLogs: LogEntry[] = [
    parseRawLogLine('c1', 'webcapo-loadbalancer', '{"level":"info","msg":"ok","status":200}', 'stdout'),
    parseRawLogLine('c2', 'mandupacapo-web-a', '{"level":"error","msg":"db timeout","status":504}', 'stderr'),
    parseRawLogLine('c2', 'mandupacapo-web-a', '{"level":"error","msg":"db timeout","status":504}', 'stderr'),
    parseRawLogLine('c3', 'mysql_db', 'WARNING connection pool high', 'stderr'),
  ];

  const grouped = runLogSqlQuery(
    sampleLogs,
    'SELECT level, COUNT(*) AS total FROM logs GROUP BY level ORDER BY total DESC'
  );
  assert.equal(grouped.rows[0]?.level, 'error');
  assert.equal(grouped.rows[0]?.total, 2);

  const filtered = runLogSqlQuery(
    sampleLogs,
    "SELECT container, message FROM logs WHERE level = 'error' AND json.status = 504 LIMIT 1"
  );
  assert.equal(filtered.rowCount, 1);
  assert.equal(filtered.rows[0]?.container, 'mandupacapo-web-a');
});

test('ConfigStore persists security password hashing, session HMAC, and alert rules', () => {
  const tmpFile = path.join(os.tmpdir(), `wrenchler-test-${Date.now()}.json`);
  try {
    const store = new ConfigStore(tmpFile);
    assert.equal(store.getAlerts().length, 11);
    store.updateSecurity({ username: 'ops', password: 'secret-pass-123', authEnabled: true });
    assert.equal(store.verifyCredentials('ops', 'secret-pass-123'), true);
    assert.equal(store.verifyCredentials('ops', 'wrong'), false);

    const token = store.signSessionToken('ops');
    assert.equal(store.verifySessionToken(token), 'ops');
    assert.equal(store.verifySessionToken(`${token}tampered`), null);
  } finally {
    fs.rmSync(tmpFile, { force: true });
  }
});

test('buildDiskUsageReport excludes InUse and Shared build cache layers from reclaimable junk', () => {
  const report = buildDiskUsageReport({
    BuildCache: [
      { ID: 'bc-active', Type: 'regular', InUse: true, Shared: false, Size: 500_000, UsageCount: 1 },
      { ID: 'bc-shared', Type: 'regular', InUse: false, Shared: true, Size: 1_125_000_000, UsageCount: 2 },
      { ID: 'bc-orphan', Type: 'regular', InUse: false, Shared: false, Size: 250_000_000, UsageCount: 0 },
    ],
  });

  assert.equal(report.categories.build_cache.count, 3);
  assert.equal(report.categories.build_cache.junkCount, 1);
  assert.equal(report.categories.build_cache.reclaimableBytes, 250_000_000);
  assert.equal(report.reclaimableBytes, 250_000_000);
  const sharedItem = report.items.find((i) => i.id === 'bc-shared');
  assert.equal(sharedItem?.inUse, true);
  assert.equal(sharedItem?.reclaimable, false);
});

test('computeDockerOverviewMetrics measures Docker-only CPU, Memory, and Disk percentages', () => {
  const c1 = makeContainer({
    id: 'run-1',
    state: 'running',
    stats: {
      cpuPercent: 40,
      memoryUsageBytes: 1_000_000_000,
      memoryLimitBytes: 8_000_000_000,
      memoryPercent: 12.5,
      netRxBytes: 0,
      netTxBytes: 0,
      netRxRateBps: 0,
      netTxRateBps: 0,
      blockReadBytes: 0,
      blockWriteBytes: 0,
      pids: 4,
      timestamp: Date.now(),
    },
  });
  const c2 = makeContainer({
    id: 'stop-1',
    state: 'exited',
    stats: { ...c1.stats, cpuPercent: 99, memoryUsageBytes: 2_000_000_000 },
  });

  const diskReport = buildDiskUsageReport({
    Images: [{ Id: 'img-1', RepoTags: ['app:latest'], Created: 1, Size: 20_000_000_000, SharedSize: 0, Containers: 1 }],
    BuildCache: [
      { ID: 'bc-shared', InUse: false, Shared: true, Size: 1_000_000_000 },
      { ID: 'bc-orphan', InUse: false, Shared: false, Size: 500_000_000 },
    ],
  });

  const res = computeDockerOverviewMetrics(
    [c1, c2],
    {
      host: { hostname: 'host', os: 'linux', distro: 'Ubuntu', kernel: '6', arch: 'x64', uptimeSeconds: 10, dockerVersion: '29' },
      cpu: { brand: 'x', cores: 4, speedGhz: 2.5, totalLoadPercent: 75, perCoreLoad: [75], loadAvg1m: 1, loadAvg5m: 1, loadAvg15m: 1 },
      memory: { totalBytes: 8_000_000_000, usedBytes: 6_000_000_000, activeBytes: 6_000_000_000, cachedBytes: 0, freeBytes: 2_000_000_000, swapTotalBytes: 0, swapUsedBytes: 0 },
      thermals: [],
      fans: [],
      gpus: [],
      disks: [{ fs: '/dev/sda1', mount: '/', totalBytes: 100_000_000_000, usedBytes: 80_000_000_000, usedPercent: 80 }],
      networkInterfaces: [],
      history: [],
      timestamp: Date.now(),
    },
    diskReport
  );

  assert.equal(res.runningCount, 1);
  assert.equal(res.dockerCpuPercent, 10); // 40 / 4 cores, ignoring stopped container and global 75%
  assert.equal(res.dockerMemPercent, 12.5); // 1 GB / 8 GB, ignoring global 75% RAM
  assert.equal(res.dockerDiskPercent, 20.5); // (20GB + 0.5GB unshared) / 100GB, ignoring global 80% disk
  assert.equal(formatMemoryGb(1_073_741_824), '1.00 GB');
  assert.equal(formatMemoryGb(536_870_912), '0.50 GB');
});
