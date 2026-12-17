import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  AlertDestination,
  AlertRule,
  HostConfigEntry,
  PruneScheduleConfig,
  SecuritySettings,
  UpdateScheduleConfig,
  WrenchlerInstanceConfig,
} from '../../shared/types.js';

interface StoredConfigFile {
  security: SecuritySettings & { passwordHash?: string; sessionSecret: string };
  hosts: HostConfigEntry[];
  alerts: AlertRule[];
  destinations: AlertDestination[];
  pruneSchedule: PruneScheduleConfig;
  updateSchedule: UpdateScheduleConfig;
}

const DEFAULT_ALERTS: AlertRule[] = [
  {
    id: 'alert-oom',
    name: 'Container killed (OOM)',
    kind: 'event',
    enabled: true,
    containerFilter: '*',
    expression: 'event == "oom"',
    windowSeconds: 0,
    cooldownSeconds: 300,
    triggeredCount: 0,
  },
  {
    id: 'alert-unhealthy',
    name: 'Container became unhealthy',
    kind: 'event',
    enabled: true,
    containerFilter: '*',
    expression: 'event == "health_status" && status == "unhealthy"',
    windowSeconds: 0,
    cooldownSeconds: 300,
    triggeredCount: 0,
  },
  {
    id: 'alert-exit-err',
    name: 'Container exited with an error',
    kind: 'event',
    enabled: true,
    containerFilter: '*',
    expression: 'event == "die" && exitCode != 0',
    windowSeconds: 0,
    cooldownSeconds: 300,
    triggeredCount: 0,
  },
  {
    id: 'alert-restart',
    name: 'Container restarted',
    kind: 'event',
    enabled: true,
    containerFilter: '*',
    expression: 'event == "restart"',
    windowSeconds: 0,
    cooldownSeconds: 300,
    triggeredCount: 0,
  },
  {
    id: 'alert-updated',
    name: 'Container updated',
    kind: 'event',
    enabled: true,
    containerFilter: '*',
    expression: 'event == "update"',
    windowSeconds: 0,
    cooldownSeconds: 60,
    triggeredCount: 0,
  },
  {
    id: 'alert-high-cpu',
    name: 'Sustained high CPU',
    kind: 'metric',
    enabled: true,
    containerFilter: '*',
    expression: 'cpu > 85',
    windowSeconds: 300,
    cooldownSeconds: 3600,
    triggeredCount: 0,
  },
  {
    id: 'alert-high-mem',
    name: 'Sustained high memory',
    kind: 'metric',
    enabled: true,
    containerFilter: '*',
    expression: 'memory > 88',
    windowSeconds: 300,
    cooldownSeconds: 3600,
    triggeredCount: 0,
  },
  {
    id: 'alert-disk-low-pct',
    name: 'Host disk usage above 88%',
    kind: 'metric',
    enabled: true,
    containerFilter: '*',
    expression: 'diskPercent > 88',
    windowSeconds: 300,
    cooldownSeconds: 3600,
    triggeredCount: 0,
  },
  {
    id: 'alert-disk-low-gb',
    name: 'Volume under 1 GB free',
    kind: 'metric',
    enabled: true,
    containerFilter: '*',
    expression: 'diskFreeGB < 1',
    windowSeconds: 300,
    cooldownSeconds: 3600,
    triggeredCount: 0,
  },
  {
    id: 'alert-log-error',
    name: 'Error log line',
    kind: 'log',
    enabled: true,
    containerFilter: '*',
    expression: 'level == "error"',
    windowSeconds: 0,
    cooldownSeconds: 300,
    triggeredCount: 0,
  },
  {
    id: 'alert-log-fatal',
    name: 'Fatal log line',
    kind: 'log',
    enabled: true,
    containerFilter: '*',
    expression: 'level == "fatal"',
    windowSeconds: 0,
    cooldownSeconds: 300,
    triggeredCount: 0,
  },
];

function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

function verifyPasswordHash(password: string, stored: string): boolean {
  const [salt, hash] = stored.split(':');
  if (!salt || !hash) return false;
  const test = crypto.scryptSync(password, salt, 64).toString('hex');
  return crypto.timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(test, 'hex'));
}

export class ConfigStore {
  private filePath: string;
  private data: StoredConfigFile;

  constructor(customPath?: string) {
    const dataDir =
      process.env.WRENCHLER_DATA_DIR ||
      (fs.existsSync('/app') ? '/app/data' : path.resolve(process.cwd(), 'data'));
    this.filePath = customPath ?? path.join(dataDir, 'wrenchler-config.json');
    this.data = this.load();
  }

  private createDefaults(): StoredConfigFile {
    const envUser = process.env.WRENCHLER_USERNAME?.trim();
    const envPass = process.env.WRENCHLER_PASSWORD?.trim();
    return {
      security: {
        authEnabled: Boolean(envUser && envPass),
        username: envUser || 'admin',
        passwordHash: envPass ? hashPassword(envPass) : undefined,
        enableActions: process.env.WRENCHLER_ENABLE_ACTIONS !== 'false',
        enableShell: process.env.WRENCHLER_ENABLE_SHELL !== 'false',
        sessionSecret: crypto.randomBytes(32).toString('hex'),
      },
      hosts: [
        {
          id: 'local',
          name: 'Local Docker',
          kind: 'local',
          endpoint: 'local',
          addedAt: new Date().toISOString(),
        },
      ],
      alerts: structuredClone(DEFAULT_ALERTS),
      destinations: [],
      pruneSchedule: {
        enabled: false,
        cadence: 'daily',
        hour: 3,
        includeDanglingImages: true,
        includeStoppedContainers: true,
        includeBuildCache: true,
      },
      updateSchedule: {
        enabled: false,
        cadence: 'weekly',
        hour: 4,
        scope: 'labelled',
      },
    };
  }

  private load(): StoredConfigFile {
    try {
      if (fs.existsSync(this.filePath)) {
        const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as Partial<StoredConfigFile>;
        const defaults = this.createDefaults();
        return {
          security: { ...defaults.security, ...parsed.security },
          hosts:
            Array.isArray(parsed.hosts) && parsed.hosts.length > 0
              ? parsed.hosts
              : defaults.hosts,
          alerts:
            Array.isArray(parsed.alerts) && parsed.alerts.length > 0
              ? parsed.alerts
              : defaults.alerts,
          destinations: Array.isArray(parsed.destinations) ? parsed.destinations : [],
          pruneSchedule: { ...defaults.pruneSchedule, ...parsed.pruneSchedule },
          updateSchedule: { ...defaults.updateSchedule, ...parsed.updateSchedule },
        };
      }
    } catch {
      // fall back to defaults
    }
    const fresh = this.createDefaults();
    this.save(fresh);
    return fresh;
  }

  private save(next = this.data): void {
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      fs.writeFileSync(this.filePath, JSON.stringify(next, null, 2), 'utf8');
    } catch {
      // continue in memory if filesystem is read-only
    }
  }

  getPublicConfig(): WrenchlerInstanceConfig {
    return {
      security: {
        authEnabled: this.data.security.authEnabled,
        username: this.data.security.username,
        enableActions: this.data.security.enableActions,
        enableShell: this.data.security.enableShell,
      },
      hosts: structuredClone(this.data.hosts),
      alerts: structuredClone(this.data.alerts),
      destinations: structuredClone(this.data.destinations),
      pruneSchedule: structuredClone(this.data.pruneSchedule),
      updateSchedule: structuredClone(this.data.updateSchedule),
    };
  }

  getSecurity(): SecuritySettings & { hasPassword: boolean } {
    return {
      authEnabled: this.data.security.authEnabled,
      username: this.data.security.username,
      enableActions: this.data.security.enableActions,
      enableShell: this.data.security.enableShell,
      hasPassword: Boolean(this.data.security.passwordHash),
    };
  }

  updateSecurity(patch: {
    authEnabled?: boolean;
    username?: string;
    password?: string;
    enableActions?: boolean;
    enableShell?: boolean;
  }): SecuritySettings {
    if (typeof patch.username === 'string' && patch.username.trim()) {
      this.data.security.username = patch.username.trim();
    }
    if (typeof patch.password === 'string' && patch.password.trim()) {
      this.data.security.passwordHash = hashPassword(patch.password);
    }
    if (typeof patch.authEnabled === 'boolean') {
      if (patch.authEnabled && !this.data.security.passwordHash) {
        throw new Error('Set a password before enabling login authentication');
      }
      this.data.security.authEnabled = patch.authEnabled;
    }
    if (typeof patch.enableActions === 'boolean') {
      this.data.security.enableActions = patch.enableActions;
    }
    if (typeof patch.enableShell === 'boolean') {
      this.data.security.enableShell = patch.enableShell;
    }
    this.save();
    return this.getPublicConfig().security;
  }

  verifyCredentials(username: string, password: string): boolean {
    if (!this.data.security.authEnabled) return true;
    if (username.trim() !== this.data.security.username) return false;
    if (!this.data.security.passwordHash) return false;
    return verifyPasswordHash(password, this.data.security.passwordHash);
  }

  signSessionToken(username: string): string {
    const exp = Date.now() + 7 * 86400_000;
    const payload = Buffer.from(JSON.stringify({ u: username, exp })).toString('base64url');
    const sig = crypto
      .createHmac('sha256', this.data.security.sessionSecret)
      .update(payload)
      .digest('base64url');
    return `${payload}.${sig}`;
  }

  verifySessionToken(token?: string): string | null {
    if (!token) return null;
    const [payload, sig] = token.split('.');
    if (!payload || !sig) return null;
    const expected = crypto
      .createHmac('sha256', this.data.security.sessionSecret)
      .update(payload)
      .digest('base64url');
    if (sig.length !== expected.length) return null;
    if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
    try {
      const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
        u?: string;
        exp?: number;
      };
      if (!parsed.u || !parsed.exp || Date.now() > parsed.exp) return null;
      return parsed.u;
    } catch {
      return null;
    }
  }

  getHosts(): HostConfigEntry[] {
    return structuredClone(this.data.hosts);
  }

  addHost(entry: Omit<HostConfigEntry, 'id' | 'addedAt'>): HostConfigEntry {
    const created: HostConfigEntry = {
      ...entry,
      id: `host-${crypto.randomBytes(4).toString('hex')}`,
      addedAt: new Date().toISOString(),
    };
    this.data.hosts.push(created);
    this.save();
    return created;
  }

  removeHost(id: string): boolean {
    if (id === 'local') throw new Error('Cannot remove the primary local Docker host');
    const before = this.data.hosts.length;
    this.data.hosts = this.data.hosts.filter((h) => h.id !== id);
    if (this.data.hosts.length !== before) {
      this.save();
      return true;
    }
    return false;
  }

  getAlerts(): AlertRule[] {
    return structuredClone(this.data.alerts);
  }

  upsertAlert(rule: Partial<AlertRule> & Pick<AlertRule, 'name' | 'kind' | 'expression'>): AlertRule {
    if (rule.id) {
      const existing = this.data.alerts.find((a) => a.id === rule.id);
      if (existing) {
        Object.assign(existing, rule);
        this.save();
        return structuredClone(existing);
      }
    }
    const created: AlertRule = {
      id: `alert-${crypto.randomBytes(4).toString('hex')}`,
      name: rule.name,
      kind: rule.kind,
      enabled: rule.enabled ?? true,
      containerFilter: rule.containerFilter ?? '*',
      expression: rule.expression,
      windowSeconds: rule.windowSeconds ?? 0,
      cooldownSeconds: rule.cooldownSeconds ?? 300,
      triggeredCount: 0,
    };
    this.data.alerts.push(created);
    this.save();
    return created;
  }

  toggleAlert(id: string, enabled: boolean): AlertRule | null {
    const found = this.data.alerts.find((a) => a.id === id);
    if (!found) return null;
    found.enabled = enabled;
    this.save();
    return structuredClone(found);
  }

  recordAlertTriggered(id: string, timestamp: number): void {
    const found = this.data.alerts.find((a) => a.id === id);
    if (!found) return;
    found.triggeredCount += 1;
    found.lastTriggeredAt = timestamp;
    this.save();
  }

  deleteAlert(id: string): boolean {
    const before = this.data.alerts.length;
    this.data.alerts = this.data.alerts.filter((a) => a.id !== id);
    if (this.data.alerts.length !== before) {
      this.save();
      return true;
    }
    return false;
  }

  getDestinations(): AlertDestination[] {
    return structuredClone(this.data.destinations);
  }

  addDestination(dest: Omit<AlertDestination, 'id' | 'createdAt'>): AlertDestination {
    const created: AlertDestination = {
      ...dest,
      id: `dest-${crypto.randomBytes(4).toString('hex')}`,
      createdAt: new Date().toISOString(),
    };
    this.data.destinations.push(created);
    this.save();
    return created;
  }

  deleteDestination(id: string): boolean {
    const before = this.data.destinations.length;
    this.data.destinations = this.data.destinations.filter((d) => d.id !== id);
    if (this.data.destinations.length !== before) {
      this.save();
      return true;
    }
    return false;
  }

  getPruneSchedule(): PruneScheduleConfig {
    return structuredClone(this.data.pruneSchedule);
  }

  updatePruneSchedule(patch: Partial<PruneScheduleConfig>): PruneScheduleConfig {
    this.data.pruneSchedule = { ...this.data.pruneSchedule, ...patch };
    this.save();
    return this.getPruneSchedule();
  }

  getUpdateSchedule(): UpdateScheduleConfig {
    return structuredClone(this.data.updateSchedule);
  }

  updateUpdateSchedule(patch: Partial<UpdateScheduleConfig>): UpdateScheduleConfig {
    this.data.updateSchedule = { ...this.data.updateSchedule, ...patch };
    this.save();
    return this.getUpdateSchedule();
  }
}
