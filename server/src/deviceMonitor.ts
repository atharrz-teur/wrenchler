import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import si from 'systeminformation';
import type {
  DeviceTelemetry,
  DiskMetric,
  FanMetric,
  GpuMetric,
  NetInterfaceMetric,
  ThermalSensor,
} from '../../shared/types.js';

const HISTORY_LIMIT = 60;

function thermalStatus(celsius: number, max: number): 'cool' | 'warm' | 'hot' {
  if (celsius >= max - 12 || celsius >= 78) return 'hot';
  if (celsius >= 58) return 'warm';
  return 'cool';
}

function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  return Promise.race([
    promise.catch(() => fallback),
    new Promise<T>((resolve) => setTimeout(() => resolve(fallback), ms)),
  ]);
}

async function readLinuxHostIdentity(): Promise<{ hostname: string | null; distro: string | null }> {
  let hostname: string | null = null;
  let distro: string | null = null;
  try {
    const raw = (await fs.readFile('/host/etc/hostname', 'utf8')).trim();
    if (raw) hostname = raw;
  } catch {
    // not mounted
  }
  for (const osRelPath of ['/host/etc/os-release', '/etc/os-release']) {
    try {
      const content = await fs.readFile(osRelPath, 'utf8');
      const match = content.match(/^PRETTY_NAME="?([^"\n]+)"?/m);
      if (match?.[1]) {
        distro = match[1].trim();
        break;
      }
    } catch {
      // ignore
    }
  }
  return { hostname, distro };
}

function classifySensorCategory(name: string): ThermalSensor['category'] {
  const lower = name.toLowerCase();
  if (lower.includes('gpu') || lower.includes('amdgpu') || lower.includes('nvidia')) return 'gpu';
  if (lower.includes('nvme') || lower.includes('ssd') || lower.includes('drivetemp')) return 'nvme';
  if (
    lower.includes('pkg') ||
    lower.includes('package') ||
    lower.includes('cpu') ||
    lower.includes('core') ||
    lower.includes('x86') ||
    lower.includes('tctl') ||
    lower.includes('tdie')
  ) {
    return 'cpu';
  }
  if (lower.includes('ambient') || lower.includes('sodimm')) return 'ambient';
  return 'board';
}

async function readLinuxSysSensors(): Promise<{ thermals: ThermalSensor[]; fans: FanMetric[] }> {
  const thermals: ThermalSensor[] = [];
  const fans: FanMetric[] = [];
  const sysRoots = ['/host/sys', '/sys'];

  for (const sysRoot of sysRoots) {
    try {
      const hwmonDir = path.join(sysRoot, 'class', 'hwmon');
      const hwmons = await fs.readdir(hwmonDir).catch(() => [] as string[]);
      for (const hw of hwmons) {
        const hwPath = path.join(hwmonDir, hw);
        let chipName = hw;
        try {
          chipName = (await fs.readFile(path.join(hwPath, 'name'), 'utf8')).trim();
        } catch {
          // keep hwmon name
        }
        try {
          const files = await fs.readdir(hwPath);
          for (const f of files) {
            const tempMatch = f.match(/^(temp\d+)_input$/);
            if (tempMatch) {
              const prefix = tempMatch[1];
              const rawVal = Number((await fs.readFile(path.join(hwPath, f), 'utf8')).trim());
              const c = rawVal / 1000;
              if (!Number.isFinite(c) || c <= 0 || c > 150) continue;

              let labelText = prefix;
              try {
                labelText = (await fs.readFile(path.join(hwPath, `${prefix}_label`), 'utf8')).trim();
              } catch {
                // fallback to prefix
              }
              let maxC = 90;
              let critC = 105;
              try {
                const m = Number((await fs.readFile(path.join(hwPath, `${prefix}_max`), 'utf8')).trim()) / 1000;
                if (Number.isFinite(m) && m > 30) maxC = m;
              } catch {
                // default
              }
              try {
                const cr = Number((await fs.readFile(path.join(hwPath, `${prefix}_crit`), 'utf8')).trim()) / 1000;
                if (Number.isFinite(cr) && cr > 30) critC = cr;
              } catch {
                // default
              }

              const fullLabel = `${chipName} · ${labelText}`;
              thermals.push({
                id: `${hw}-${prefix}`,
                label: fullLabel,
                category: classifySensorCategory(`${chipName} ${labelText}`),
                celsius: Number(c.toFixed(1)),
                maxCelsius: Math.round(maxC),
                criticalCelsius: Math.round(critC),
                status: thermalStatus(c, maxC),
              });
            }

            const fanMatch = f.match(/^(fan\d+)_input$/);
            if (fanMatch) {
              const prefix = fanMatch[1];
              const rpm = Number((await fs.readFile(path.join(hwPath, f), 'utf8')).trim());
              if (Number.isFinite(rpm) && rpm >= 0 && rpm <= 15000) {
                let fanLabel = `${chipName} ${prefix}`;
                try {
                  const lbl = (await fs.readFile(path.join(hwPath, `${prefix}_label`), 'utf8')).trim();
                  if (lbl) fanLabel = `${chipName} · ${lbl}`;
                } catch {
                  // default
                }
                fans.push({
                  id: `${hw}-${prefix}`,
                  label: fanLabel,
                  rpm,
                  maxRpm: 4200,
                });
              }
            }
          }
        } catch {
          // ignore unreadable hwmon entry
        }
      }

      if (thermals.length === 0) {
        const thermalDir = path.join(sysRoot, 'class', 'thermal');
        const entries = await fs.readdir(thermalDir).catch(() => [] as string[]);
        for (const entry of entries) {
          if (!entry.startsWith('thermal_zone')) continue;
          try {
            const typeRaw = await fs.readFile(path.join(thermalDir, entry, 'type'), 'utf8');
            const tempRaw = await fs.readFile(path.join(thermalDir, entry, 'temp'), 'utf8');
            const c = Number(tempRaw.trim()) / 1000;
            if (!Number.isFinite(c) || c <= 0 || c > 150) continue;
            const label = typeRaw.trim();
            thermals.push({
              id: `linux-${entry}`,
              label,
              category: classifySensorCategory(label),
              celsius: Number(c.toFixed(1)),
              maxCelsius: 95,
              criticalCelsius: 105,
              status: thermalStatus(c, 95),
            });
          } catch {
            // ignore unreadable zone
          }
        }
      }

      if (thermals.length > 0 || fans.length > 0) break;
    } catch {
      // try next sysRoot
    }
  }

  return { thermals, fans };
}

interface CpuTimes {
  idle: number;
  total: number;
}

export class DeviceMonitor {
  private history: DeviceTelemetry['history'] = [];
  private latest: DeviceTelemetry;
  private timer: NodeJS.Timeout | null = null;
  private collecting = false;
  private prevCpuTimes: CpuTimes[] = [];

  // Optional slower hardware probes refreshed asynchronously with tight timeouts.
  private cachedSiTemp: { main: number | null; cores: number[]; max: number | null } | null = null;
  private cachedGpus: GpuMetric[] = [];
  private cachedDisks: DiskMetric[] = [];
  private cachedNetStats: Map<string, { rxBps: number; txBps: number }> = new Map();
  private cachedDistro: string | null = null;
  private cachedHostname: string | null = null;
  private slowProbeTick = 0;
  private slowBusy = false;

  constructor() {
    this.prevCpuTimes = this.captureCpuTimes();
    this.latest = this.buildFastSnapshotSync([], []);
    void this.collect();
    this.timer = setInterval(() => {
      void this.collect();
    }, 2200);
  }

  private captureCpuTimes(): CpuTimes[] {
    return os.cpus().map((c) => {
      const t = c.times;
      const total = t.user + t.nice + t.sys + t.idle + t.irq;
      return { idle: t.idle, total };
    });
  }

  private computePerCoreLoad(): number[] {
    const current = this.captureCpuTimes();
    const loads = current.map((cur, idx) => {
      const prev = this.prevCpuTimes[idx];
      if (!prev) return 12;
      const totalDelta = cur.total - prev.total;
      const idleDelta = cur.idle - prev.idle;
      if (totalDelta <= 0) {
        return cur.total > 0
          ? Number(Math.max(1, Math.min(100, ((cur.total - cur.idle) / cur.total) * 100)).toFixed(1))
          : 0;
      }
      return Number(Math.max(0, Math.min(100, ((totalDelta - idleDelta) / totalDelta) * 100)).toFixed(1));
    });
    this.prevCpuTimes = current;
    return loads;
  }

  private buildFastSnapshotSync(linuxThermals: ThermalSensor[], linuxFans: FanMetric[]): DeviceTelemetry {
    const cpus = os.cpus();
    const perCoreLoad = this.computePerCoreLoad();
    const totalLoadPercent = Number(
      (perCoreLoad.reduce((a, b) => a + b, 0) / Math.max(1, perCoreLoad.length)).toFixed(1)
    );
    const cpuModel = cpus[0]?.model?.trim() || 'Local Host CPU';
    const speedGhz = Number(((cpus[0]?.speed || 3200) / 1000).toFixed(2));
    const [load1, load5, load15] = os.loadavg();

    const totalMem = os.totalmem();
    const freeMem = os.freemem();
    const usedMem = Math.max(0, totalMem - freeMem);

    const thermals: ThermalSensor[] = [...linuxThermals];

    if (!thermals.some((t) => t.category === 'cpu') && this.cachedSiTemp?.main && this.cachedSiTemp.main > 0) {
      thermals.push({
        id: 'cpu-pkg',
        label: 'CPU Package',
        category: 'cpu',
        celsius: Number(this.cachedSiTemp.main.toFixed(1)),
        maxCelsius: this.cachedSiTemp.max && this.cachedSiTemp.max > 0 ? this.cachedSiTemp.max : 95,
        criticalCelsius: 105,
        status: thermalStatus(this.cachedSiTemp.main, 95),
      });
      this.cachedSiTemp.cores.forEach((c, idx) => {
        if (c > 0) {
          thermals.push({
            id: `cpu-core-${idx}`,
            label: `Core #${idx}`,
            category: 'cpu',
            celsius: Number(c.toFixed(1)),
            maxCelsius: 95,
            criticalCelsius: 105,
            status: thermalStatus(c, 95),
          });
        }
      });
    }

    for (const [idx, g] of this.cachedGpus.entries()) {
      if (g.temperatureCelsius && g.temperatureCelsius > 0) {
        thermals.push({
          id: `gpu-${idx}`,
          label: g.name,
          category: 'gpu',
          celsius: Number(g.temperatureCelsius.toFixed(1)),
          maxCelsius: 90,
          criticalCelsius: 98,
          status: thermalStatus(g.temperatureCelsius, 90),
        });
      }
    }

    const fans: FanMetric[] = [...linuxFans];

    const rawNics = os.networkInterfaces();
    const networkInterfaces: NetInterfaceMetric[] = [];
    for (const [iface, addrs] of Object.entries(rawNics)) {
      if (!addrs) continue;
      const ipv4 = addrs.find((a) => a.family === 'IPv4' && !a.internal);
      if (!ipv4) continue;
      const st = this.cachedNetStats.get(iface);
      networkInterfaces.push({
        iface,
        ip4: ipv4.address,
        mac: ipv4.mac || '—',
        speedMbps: 1000,
        operstate: 'up',
        rxBps: st?.rxBps ?? 0,
        txBps: st?.txBps ?? 0,
      });
    }

    const maxTempCelsius = thermals.reduce((acc, t) => Math.max(acc, t.celsius), 0);
    const memoryPercent = Number(((usedMem / Math.max(1, totalMem)) * 100).toFixed(1));
    const netRxBps = networkInterfaces.reduce((sum, n) => sum + n.rxBps, 0);
    const netTxBps = networkInterfaces.reduce((sum, n) => sum + n.txBps, 0);

    const now = Date.now();
    this.history.push({
      timestamp: now,
      cpuPercent: totalLoadPercent,
      memoryPercent,
      maxTempCelsius,
      netRxBps,
      netTxBps,
    });
    if (this.history.length > HISTORY_LIMIT) {
      this.history.splice(0, this.history.length - HISTORY_LIMIT);
    }

    return {
      timestamp: now,
      host: {
        hostname: this.cachedHostname ?? os.hostname(),
        platform: os.platform(),
        distro: this.cachedDistro ?? `${os.type()} ${os.release()}`,
        kernel: os.release(),
        arch: os.arch(),
        uptimeSeconds: os.uptime(),
      },
      cpu: {
        brand: cpuModel,
        cores: cpus.length || 4,
        physicalCores: Math.max(1, Math.floor((cpus.length || 4) / 2)),
        speedGhz,
        totalLoadPercent,
        perCoreLoad,
        loadAvg1m: Number((load1 || totalLoadPercent / 25).toFixed(2)),
        loadAvg5m: Number((load5 || (totalLoadPercent / 27) * 0.94).toFixed(2)),
        loadAvg15m: Number((load15 || (totalLoadPercent / 30) * 0.88).toFixed(2)),
      },
      memory: {
        totalBytes: totalMem,
        usedBytes: usedMem,
        activeBytes: usedMem,
        cachedBytes: 0,
        freeBytes: freeMem,
        swapTotalBytes: 0,
        swapUsedBytes: 0,
      },
      thermals,
      fans,
      gpus: this.cachedGpus,
      disks: this.cachedDisks,
      networkInterfaces: networkInterfaces.slice(0, 6),
      history: [...this.history],
    };
  }

  private async refreshFastDisks(): Promise<void> {
    const roots = process.platform === 'win32' ? ['C:\\', 'D:\\'] : ['/'];
    const found: DiskMetric[] = [];
    for (const root of roots) {
      try {
        const stat = await fs.statfs(root);
        const totalBytes = stat.blocks * stat.bsize;
        const freeBytes = stat.bfree * stat.bsize;
        const usedBytes = Math.max(0, totalBytes - freeBytes);
        if (totalBytes > 0) {
          found.push({
            device: root,
            mount: root,
            fsType: process.platform === 'win32' ? 'NTFS' : 'ext4/overlay',
            usedBytes,
            totalBytes,
            usedPercent: Number(((usedBytes / totalBytes) * 100).toFixed(1)),
            readBps: 0,
            writeBps: 0,
          });
        }
      } catch {
        // drive/mount absent
      }
    }
    if (found.length > 0) {
      this.cachedDisks = found;
    }
  }

  private async refreshSlowHardwareProbes(): Promise<void> {
    if (this.slowBusy) return;
    this.slowBusy = true;
    try {
      const [osInfo, temp, netStats, graphics] = await Promise.all([
        this.cachedDistro ? Promise.resolve(null) : withTimeout(si.osInfo(), 1200, null),
        withTimeout(si.cpuTemperature(), 1200, null),
        withTimeout(si.networkStats(), 1200, []),
        this.cachedGpus.length > 0 ? Promise.resolve(null) : withTimeout(si.graphics(), 1200, null),
      ]);

      if (osInfo?.distro) {
        this.cachedDistro = `${osInfo.distro} ${osInfo.release ?? ''}`.trim();
      }
      if (temp && typeof temp.main === 'number' && temp.main > 0) {
        this.cachedSiTemp = {
          main: temp.main,
          cores: Array.isArray(temp.cores) ? temp.cores : [],
          max: temp.max ?? null,
        };
      }
      if (Array.isArray(netStats) && netStats.length > 0) {
        for (const st of netStats) {
          this.cachedNetStats.set(st.iface, {
            rxBps: Math.max(0, Math.round(st.rx_sec ?? 0)),
            txBps: Math.max(0, Math.round(st.tx_sec ?? 0)),
          });
        }
      }
      if (graphics?.controllers && graphics.controllers.length > 0) {
        this.cachedGpus = graphics.controllers.map((g) => ({
          name: g.model || 'Graphics Adapter',
          utilizationPercent: Number((g.utilizationGpu ?? 0).toFixed(1)),
          memoryUsedMB: g.memoryUsed ?? 0,
          memoryTotalMB: g.vram ?? 0,
          temperatureCelsius: g.temperatureGpu ?? null,
          powerWatts: g.powerDraw ?? null,
        }));
      }
    } finally {
      this.slowBusy = false;
    }
  }

  async collect(): Promise<DeviceTelemetry> {
    if (this.collecting) return this.latest;
    this.collecting = true;
    try {
      const [linuxSensors, identity] = await Promise.all([
        process.platform === 'linux'
          ? readLinuxSysSensors()
          : Promise.resolve({ thermals: [] as ThermalSensor[], fans: [] as FanMetric[] }),
        process.platform === 'linux' && !this.cachedHostname
          ? readLinuxHostIdentity()
          : Promise.resolve({ hostname: null, distro: null }),
        this.refreshFastDisks(),
      ]);

      if (identity.hostname) this.cachedHostname = identity.hostname;
      if (identity.distro && !this.cachedDistro) this.cachedDistro = identity.distro;

      this.latest = this.buildFastSnapshotSync(linuxSensors.thermals, linuxSensors.fans);

      this.slowProbeTick += 1;
      if (this.slowProbeTick === 1 || this.slowProbeTick % 5 === 0) {
        void this.refreshSlowHardwareProbes();
      }

      return this.latest;
    } finally {
      this.collecting = false;
    }
  }

  getLatest(): Promise<DeviceTelemetry> {
    return Promise.resolve(this.latest);
  }

  dispose(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
