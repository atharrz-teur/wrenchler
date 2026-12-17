import crypto from 'node:crypto';
import type { AlertDestination, AlertRule, AlertTriggerEvent, LogEntry } from '../../shared/types.js';
import type { ConfigStore } from './configStore.js';
import type { DeviceMonitor } from './deviceMonitor.js';
import type { DockerService } from './dockerService.js';

const HISTORY_LIMIT = 100;

function matchesContainerFilter(filter: string, containerName: string): boolean {
  const f = filter.trim();
  if (!f || f === '*') return true;
  return containerName.toLowerCase().includes(f.toLowerCase());
}

export class AlertEngine {
  private events: AlertTriggerEvent[] = [];
  private unreadCount = 0;
  private lastFiredMap = new Map<string, number>();
  private eventStream: (NodeJS.ReadableStream & { destroy?: () => void }) | null = null;
  private metricTimer: NodeJS.Timeout | null = null;
  private logTimers = new Map<string, () => void>();
  private startedAt = Date.now();

  constructor(
    private config: ConfigStore,
    private dockerService: DockerService,
    private deviceMonitor: DeviceMonitor
  ) {
    void this.startEventListener();
    this.metricTimer = setInterval(() => {
      void this.evaluateMetrics();
    }, 15000);
  }

  getHistory(): { events: AlertTriggerEvent[]; unreadCount: number } {
    return {
      events: [...this.events],
      unreadCount: this.unreadCount,
    };
  }

  markRead(): void {
    this.unreadCount = 0;
  }

  private async dispatchDestination(dest: AlertDestination, event: AlertTriggerEvent): Promise<void> {
    if (!dest.enabled || !dest.url) return;
    const text = `[Wrenchler Alert] ${event.ruleName} — ${event.containerName}: ${event.summary}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      if (dest.kind === 'discord') {
        await fetch(dest.url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ content: text }),
          signal: controller.signal,
        });
      } else if (dest.kind === 'slack') {
        await fetch(dest.url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text }),
          signal: controller.signal,
        });
      } else if (dest.kind === 'ntfy') {
        await fetch(dest.url, {
          method: 'POST',
          headers: { Title: `Wrenchler: ${event.ruleName}` },
          body: `${event.containerName}: ${event.summary}`,
          signal: controller.signal,
        });
      } else {
        await fetch(dest.url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(event),
          signal: controller.signal,
        });
      }
    } catch {
      // swallow webhook errors to protect host loop
    } finally {
      clearTimeout(timer);
    }
  }

  async testDestination(dest: AlertDestination): Promise<{ ok: boolean; error?: string }> {
    const sample: AlertTriggerEvent = {
      id: `test-${crypto.randomBytes(3).toString('hex')}`,
      ruleId: 'test',
      ruleName: 'Test Notification',
      containerName: 'wrenchler',
      summary: 'Test alert delivery from Wrenchler local instance.',
      timestamp: Date.now(),
    };
    try {
      await this.dispatchDestination({ ...dest, enabled: true }, sample);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  private async fireRule(rule: AlertRule, containerName: string, summary: string): Promise<void> {
    if (!rule.enabled || !matchesContainerFilter(rule.containerFilter, containerName)) return;
    const key = `${rule.id}::${containerName}`;
    const now = Date.now();
    const last = this.lastFiredMap.get(key) ?? 0;
    if (now - last < rule.cooldownSeconds * 1000) return;

    this.lastFiredMap.set(key, now);
    this.config.recordAlertTriggered(rule.id, now);

    const record: AlertTriggerEvent = {
      id: `evt-${crypto.randomBytes(4).toString('hex')}`,
      ruleId: rule.id,
      ruleName: rule.name,
      containerName,
      summary,
      timestamp: now,
    };

    this.events.unshift(record);
    if (this.events.length > HISTORY_LIMIT) {
      this.events.length = HISTORY_LIMIT;
    }
    this.unreadCount += 1;

    const dests = this.config.getDestinations();
    await Promise.all(dests.map((d) => this.dispatchDestination(d, record)));
  }

  private async startEventListener(): Promise<void> {
    if (!(await this.dockerService.isConnected())) return;
    try {
      const docker = this.dockerService.getDockerClient();
      const stream = (await docker.getEvents({
        filters: { type: ['container'] },
      })) as unknown as NodeJS.ReadableStream & { destroy?: () => void };
      this.eventStream = stream;

      let carry = '';
      stream.on('data', (chunk: Buffer | string) => {
        carry += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : chunk;
        const lines = carry.split('\n');
        carry = lines.pop() ?? '';
        for (const line of lines) {
          if (!line.trim()) continue;
          try {
            const ev = JSON.parse(line) as {
              Action?: string;
              status?: string;
              Actor?: { Attributes?: Record<string, string> };
            };
            void this.handleDockerEvent(ev);
          } catch {
            // ignore partial JSON
          }
        }
      });

      stream.on('error', () => {
        this.eventStream = null;
      });
    } catch {
      // ignore when Docker is unavailable
    }
  }

  private async handleDockerEvent(ev: {
    Action?: string;
    status?: string;
    Actor?: { Attributes?: Record<string, string> };
  }): Promise<void> {
    const action = (ev.Action ?? ev.status ?? '').toLowerCase();
    const attrs = ev.Actor?.Attributes ?? {};
    const name = attrs.name || 'container';
    const rules = this.config.getAlerts().filter((r) => r.enabled && r.kind === 'event');

    for (const rule of rules) {
      if (action === 'oom' && rule.expression.includes('"oom"')) {
        await this.fireRule(rule, name, 'Out of memory (OOM) kill detected');
      } else if (
        action.startsWith('health_status') &&
        attrs.healthStatus === 'unhealthy' &&
        rule.expression.includes('unhealthy')
      ) {
        await this.fireRule(rule, name, 'Container health check reported unhealthy');
      } else if (action === 'die' && rule.expression.includes('exitCode')) {
        const code = Number(attrs.exitCode ?? 0);
        if (code !== 0 && code !== 130 && code !== 143) {
          await this.fireRule(rule, name, `Container exited with status code ${code}`);
        }
      } else if (action === 'restart' && rule.expression.includes('"restart"')) {
        await this.fireRule(rule, name, 'Container restarted');
      }
    }
  }

  async notifyContainerUpdated(containerName: string, image: string): Promise<void> {
    const rules = this.config.getAlerts().filter((r) => r.enabled && r.kind === 'event');
    for (const rule of rules) {
      if (rule.expression.includes('"update"')) {
        await this.fireRule(rule, containerName, `Updated image to ${image}`);
      }
    }
  }

  async evaluateLogEntry(entry: LogEntry): Promise<void> {
    if (new Date(entry.timestamp).getTime() < this.startedAt - 10_000) return;
    const rules = this.config.getAlerts().filter((r) => r.enabled && r.kind === 'log');
    for (const rule of rules) {
      const expr = rule.expression.toLowerCase();
      if (expr.includes('level == "error"') && entry.level === 'error') {
        await this.fireRule(rule, entry.containerName, entry.message.slice(0, 140));
      } else if (expr.includes('level == "fatal"') && entry.level === 'fatal') {
        await this.fireRule(rule, entry.containerName, entry.message.slice(0, 140));
      }
    }
  }

  private async evaluateMetrics(): Promise<void> {
    const rules = this.config.getAlerts().filter((r) => r.enabled && r.kind === 'metric');
    if (rules.length === 0) return;

    const [containersRes, telemetry] = await Promise.all([
      this.dockerService.listContainers().catch(() => ({ dockerConnected: false, containers: [] })),
      this.deviceMonitor.getLatest().catch(() => null),
    ]);

    for (const rule of rules) {
      const expr = rule.expression.trim();
      const cpuMatch = expr.match(/^cpu\s*>\s*(\d+(?:\.\d+)?)$/i);
      if (cpuMatch) {
        const threshold = Number(cpuMatch[1]);
        for (const c of containersRes.containers) {
          if (c.state === 'running' && c.stats.cpuPercent > threshold) {
            await this.fireRule(rule, c.name, `CPU usage ${c.stats.cpuPercent.toFixed(1)}% (> ${threshold}%)`);
          }
        }
      }

      const memMatch = expr.match(/^memory\s*>\s*(\d+(?:\.\d+)?)$/i);
      if (memMatch) {
        const threshold = Number(memMatch[1]);
        for (const c of containersRes.containers) {
          if (c.state === 'running' && c.stats.memoryPercent > threshold) {
            await this.fireRule(rule, c.name, `Memory usage ${c.stats.memoryPercent.toFixed(1)}% (> ${threshold}%)`);
          }
        }
      }

      if (telemetry?.disks[0]) {
        const disk = telemetry.disks[0];
        const diskPctMatch = expr.match(/^diskPercent\s*>\s*(\d+(?:\.\d+)?)$/i);
        if (diskPctMatch && disk.usedPercent > Number(diskPctMatch[1])) {
          await this.fireRule(
            rule,
            telemetry.host.hostname,
            `Disk ${disk.mount} usage ${disk.usedPercent}% (> ${diskPctMatch[1]}%)`
          );
        }
        const diskFreeMatch = expr.match(/^diskFreeGB\s*<\s*(\d+(?:\.\d+)?)$/i);
        if (diskFreeMatch) {
          const freeGb = (disk.totalBytes - disk.usedBytes) / 1024 ** 3;
          if (freeGb < Number(diskFreeMatch[1])) {
            await this.fireRule(
              rule,
              telemetry.host.hostname,
              `Disk ${disk.mount} free space ${freeGb.toFixed(2)} GB (< ${diskFreeMatch[1]} GB)`
            );
          }
        }
      }
    }
  }

  dispose(): void {
    if (this.metricTimer) clearInterval(this.metricTimer);
    this.eventStream?.destroy?.();
    for (const unsub of this.logTimers.values()) unsub();
  }
}
