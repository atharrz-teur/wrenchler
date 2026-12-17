import { motion } from 'framer-motion';
import {
  Cpu,
  Fan,
  Flame,
  HardDrive,
  MemoryStick,
  MonitorCheck,
  Network,
  Server,
  Thermometer,
} from 'lucide-react';
import type { DeviceTelemetry, ThermalSensor } from '../../../shared/types';
import { formatBps, formatBytes, formatUptime } from '../api/client';
import { formatMemoryGb } from '../utils/dockerMetrics';

interface DeviceMonitorViewProps {
  telemetry: DeviceTelemetry | null;
}

const SENSOR_COLORS: Record<ThermalSensor['status'], string> = {
  cool: '#9de7e2',
  warm: '#f9f378',
  hot: '#ecbeea',
};

function RadialGauge({
  value,
  max,
  color,
  label,
  sublabel,
  unit = '°C',
}: {
  value: number;
  max: number;
  color: string;
  label: string;
  sublabel: string;
  unit?: string;
}) {
  const pct = Math.max(0, Math.min(1, value / Math.max(1, max)));
  const r = 34;
  const circ = 2 * Math.PI * r;
  const offset = circ * (1 - pct);

  return (
    <motion.div
      whileHover={{ y: -3 }}
      transition={{ type: 'spring', stiffness: 300, damping: 24 }}
      className="liquid-glass specular-card"
      style={{
        borderRadius: 20,
        padding: 15,
        display: 'flex',
        alignItems: 'center',
        gap: 14,
      }}
    >
      <div style={{ position: 'relative', width: 84, height: 84, flexShrink: 0 }}>
        <svg width="84" height="84" viewBox="0 0 84 84" style={{ transform: 'rotate(-90deg)' }}>
          <circle
            cx="42"
            cy="42"
            r={r}
            fill="none"
            stroke="rgba(140, 125, 175, 0.2)"
            strokeWidth="7"
          />
          <motion.circle
            cx="42"
            cy="42"
            r={r}
            fill="none"
            stroke={color}
            strokeWidth="7"
            strokeLinecap="round"
            strokeDasharray={circ}
            animate={{ strokeDashoffset: offset }}
            transition={{ duration: 0.7, ease: [0.22, 1, 0.36, 1] }}
          />
        </svg>
        <div
          style={{
            position: 'absolute',
            inset: 0,
            display: 'grid',
            placeItems: 'center',
            textAlign: 'center',
          }}
        >
          <span style={{ fontSize: 15.5, fontWeight: 800 }}>
            {value.toFixed(1)}
            <span style={{ fontSize: 11, fontWeight: 600 }}>{unit}</span>
          </span>
        </div>
      </div>

      <div style={{ minWidth: 0 }}>
        <div style={{ fontSize: 13.5, fontWeight: 750 }}>{label}</div>
        <div className="mono" style={{ fontSize: 11, color: 'var(--ink-muted)', marginTop: 3 }}>
          {sublabel}
        </div>
      </div>
    </motion.div>
  );
}

function SparklineCard({
  title,
  valueLabel,
  values,
  maxValue,
  stroke,
  fillId,
}: {
  title: string;
  valueLabel: string;
  values: number[];
  maxValue: number;
  stroke: string;
  fillId: string;
}) {
  const width = 300;
  const height = 74;
  const pts = values.length > 1 ? values : [0, values[0] ?? 0];
  const stepX = width / Math.max(1, pts.length - 1);

  const coords = pts.map((v, i) => {
    const x = i * stepX;
    const norm = Math.max(0, Math.min(1, v / Math.max(1, maxValue)));
    const y = height - 6 - norm * (height - 14);
    return { x, y };
  });

  const linePath = coords
    .map((p, idx) => `${idx === 0 ? 'M' : 'L'} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`)
    .join(' ');
  const areaPath = `${linePath} L ${width} ${height} L 0 ${height} Z`;

  return (
    <div className="liquid-glass specular-card" style={{ borderRadius: 20, padding: 15 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', marginBottom: 8 }}>
        <span style={{ fontSize: 12.5, fontWeight: 700, color: 'var(--ink-secondary)' }}>{title}</span>
        <span style={{ fontSize: 18, fontWeight: 800 }}>{valueLabel}</span>
      </div>
      <svg viewBox={`0 0 ${width} ${height}`} style={{ width: '100%', height: 74, overflow: 'visible' }}>
        <defs>
          <linearGradient id={fillId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={stroke} stopOpacity="0.45" />
            <stop offset="100%" stopColor={stroke} stopOpacity="0.02" />
          </linearGradient>
        </defs>
        <path d={areaPath} fill={`url(#${fillId})`} />
        <path d={linePath} fill="none" stroke={stroke} strokeWidth="2.5" strokeLinecap="round" />
      </svg>
    </div>
  );
}

export function DeviceMonitorView({ telemetry }: DeviceMonitorViewProps) {
  if (!telemetry) {
    return (
      <div className="liquid-glass" style={{ borderRadius: 24, height: '100%', display: 'grid', placeItems: 'center' }}>
        <span style={{ color: 'var(--ink-muted)' }}>Collecting local host &amp; thermal telemetry...</span>
      </div>
    );
  }

  const memPct = (telemetry.memory.activeBytes / Math.max(1, telemetry.memory.totalBytes)) * 100;
  const cachedPct = (telemetry.memory.cachedBytes / Math.max(1, telemetry.memory.totalBytes)) * 100;
  const peakTemp = telemetry.thermals.reduce((m, t) => Math.max(m, t.celsius), 0);
  const primaryDisk = telemetry.disks[0];

  return (
    <div style={{ height: '100%', overflowY: 'auto', paddingRight: 4 }}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 14, paddingBottom: 12 }}>
      {/* Host Header Banner */}
      <motion.div
        initial={{ opacity: 0, y: 10 }}
        animate={{ opacity: 1, y: 0 }}
        className="liquid-glass specular-card"
        style={{
          borderRadius: 22,
          padding: '16px 20px',
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 14,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
          <div
            style={{
              width: 46,
              height: 46,
              borderRadius: 15,
              background: 'linear-gradient(135deg, rgba(157, 231, 226, 0.72), rgba(215, 169, 236, 0.72))',
              border: '1px solid var(--glass-border)',
              display: 'grid',
              placeItems: 'center',
            }}
          >
            <Server size={22} />
          </div>
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <h2 style={{ margin: 0, fontSize: 18, fontWeight: 800 }}>{telemetry.host.hostname}</h2>
              <span
                className="mono"
                style={{
                  fontSize: 10.5,
                  padding: '2px 8px',
                  borderRadius: 999,
                  background:
                    telemetry.thermals.length > 0
                      ? 'rgba(195, 238, 121, 0.35)'
                      : 'rgba(157, 231, 226, 0.3)',
                  border: '1px solid var(--glass-border)',
                }}
              >
                {telemetry.thermals.length > 0 ? 'HARDWARE SENSORS' : 'HOST TELEMETRY'}
              </span>
            </div>
            <div className="mono" style={{ fontSize: 11.5, color: 'var(--ink-muted)', marginTop: 3 }}>
              {telemetry.host.distro} · Kernel {telemetry.host.kernel} ({telemetry.host.arch}) · Up{' '}
              {formatUptime(telemetry.host.uptimeSeconds)}
            </div>
          </div>
        </div>

        <div className="mono" style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
          <div className="liquid-glass-subtle" style={{ padding: '8px 12px', borderRadius: 14 }}>
            <div style={{ fontSize: 10, color: 'var(--ink-muted)' }}>GLOBAL CPU</div>
            <strong>{telemetry.cpu.totalLoadPercent.toFixed(1)}%</strong>
          </div>
          <div className="liquid-glass-subtle" style={{ padding: '8px 12px', borderRadius: 14 }}>
            <div style={{ fontSize: 10, color: 'var(--ink-muted)' }}>GLOBAL RAM</div>
            <strong>{formatMemoryGb(telemetry.memory.activeBytes)} / {formatMemoryGb(telemetry.memory.totalBytes)}</strong>
          </div>
          {primaryDisk && (
            <div className="liquid-glass-subtle" style={{ padding: '8px 12px', borderRadius: 14 }}>
              <div style={{ fontSize: 10, color: 'var(--ink-muted)' }}>GLOBAL DISK ({primaryDisk.mount})</div>
              <strong>{primaryDisk.usedPercent.toFixed(1)}%</strong>
            </div>
          )}
          <div className="liquid-glass-subtle" style={{ padding: '8px 12px', borderRadius: 14 }}>
            <div style={{ fontSize: 10, color: 'var(--ink-muted)' }}>LOAD AVG</div>
            <strong>
              {telemetry.cpu.loadAvg1m} / {telemetry.cpu.loadAvg5m} / {telemetry.cpu.loadAvg15m}
            </strong>
          </div>
          <div className="liquid-glass-subtle" style={{ padding: '8px 12px', borderRadius: 14 }}>
            <div style={{ fontSize: 10, color: 'var(--ink-muted)' }}>PEAK TEMP</div>
            <strong style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <Flame size={13} /> {peakTemp.toFixed(1)}°C
            </strong>
          </div>
        </div>
      </motion.div>

      {/* Thermal Sensors Grid */}
      <div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 13, fontWeight: 750, marginBottom: 9, paddingLeft: 4 }}>
          <Thermometer size={15} /> Thermal Sensors
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(230px, 1fr))', gap: 12 }}>
          {telemetry.thermals.map((sensor) => (
            <RadialGauge
              key={sensor.id}
              value={sensor.celsius}
              max={sensor.criticalCelsius}
              color={SENSOR_COLORS[sensor.status]}
              label={sensor.label}
              sublabel={`${sensor.category.toUpperCase()} · ${sensor.status.toUpperCase()} · crit ${sensor.criticalCelsius}°C`}
            />
          ))}
        </div>
      </div>

      {/* Live History Sparklines (Global Host Resource Usage) */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(250px, 1fr))', gap: 12 }}>
        <SparklineCard
          title="Global Host CPU"
          valueLabel={`${telemetry.cpu.totalLoadPercent.toFixed(1)}%`}
          values={telemetry.history.map((h) => h.cpuPercent)}
          maxValue={100}
          stroke="#d7a9ec"
          fillId="gradCpu"
        />
        <SparklineCard
          title="Global Host Memory"
          valueLabel={`${formatMemoryGb(telemetry.memory.activeBytes)} / ${formatMemoryGb(telemetry.memory.totalBytes)}`}
          values={telemetry.history.map((h) => (h.memoryPercent / 100) * telemetry.memory.totalBytes)}
          maxValue={Math.max(1, telemetry.memory.totalBytes)}
          stroke="#9de7e2"
          fillId="gradMem"
        />
        <SparklineCard
          title="Peak Thermal Trend"
          valueLabel={`${peakTemp.toFixed(1)}°C`}
          values={telemetry.history.map((h) => h.maxTempCelsius)}
          maxValue={105}
          stroke="#f9f378"
          fillId="gradTemp"
        />
      </div>

      {/* CPU Per-Core + Memory Breakdown */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))', gap: 12 }}>
        <div className="liquid-glass specular-card" style={{ borderRadius: 20, padding: 16 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7, fontSize: 13.5, fontWeight: 750 }}>
              <Cpu size={15} /> {telemetry.cpu.brand}
            </span>
            <span className="mono" style={{ fontSize: 11.5, color: 'var(--ink-muted)' }}>
              {telemetry.cpu.cores} threads · {telemetry.cpu.speedGhz} GHz
            </span>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(72px, 1fr))', gap: 8 }}>
            {telemetry.cpu.perCoreLoad.map((load, idx) => (
              <div key={idx} className="liquid-glass-subtle" style={{ borderRadius: 12, padding: '7px 9px' }}>
                <div className="mono" style={{ fontSize: 10.5, color: 'var(--ink-muted)', display: 'flex', justifyContent: 'space-between' }}>
                  <span>C{idx}</span>
                  <span>{load.toFixed(0)}%</span>
                </div>
                <div style={{ height: 6, borderRadius: 999, background: 'rgba(130, 120, 170, 0.2)', marginTop: 6, overflow: 'hidden' }}>
                  <motion.div
                    animate={{ width: `${Math.min(100, load)}%` }}
                    transition={{ duration: 0.5 }}
                    style={{
                      height: '100%',
                      borderRadius: 999,
                      background: load > 80 ? '#ecbeea' : load > 55 ? '#f9f378' : '#c3ee79',
                    }}
                  />
                </div>
              </div>
            ))}
          </div>
        </div>

        <div className="liquid-glass specular-card" style={{ borderRadius: 20, padding: 16, display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7, fontSize: 13.5, fontWeight: 750 }}>
              <MemoryStick size={15} /> Memory &amp; Swap
            </span>
            <span className="mono" style={{ fontSize: 12, fontWeight: 700 }}>
              {formatBytes(telemetry.memory.activeBytes)} / {formatBytes(telemetry.memory.totalBytes)}
            </span>
          </div>

          <div
            style={{
              height: 18,
              borderRadius: 999,
              overflow: 'hidden',
              background: 'rgba(130, 120, 170, 0.18)',
              display: 'flex',
              border: '1px solid var(--glass-border)',
            }}
          >
            <motion.div
              animate={{ width: `${memPct}%` }}
              transition={{ duration: 0.6 }}
              style={{ background: 'linear-gradient(90deg, #d7a9ec, #ecbeea)' }}
              title="Active"
            />
            <motion.div
              animate={{ width: `${cachedPct}%` }}
              transition={{ duration: 0.6 }}
              style={{ background: '#9de7e2' }}
              title="Cached"
            />
          </div>

          <div className="mono" style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 8, fontSize: 11.5 }}>
            <div className="liquid-glass-subtle" style={{ padding: 9, borderRadius: 12 }}>
              <div style={{ color: 'var(--ink-muted)', fontSize: 10 }}>ACTIVE</div>
              <strong>{formatBytes(telemetry.memory.activeBytes)}</strong>
            </div>
            <div className="liquid-glass-subtle" style={{ padding: 9, borderRadius: 12 }}>
              <div style={{ color: 'var(--ink-muted)', fontSize: 10 }}>CACHED</div>
              <strong>{formatBytes(telemetry.memory.cachedBytes)}</strong>
            </div>
            <div className="liquid-glass-subtle" style={{ padding: 9, borderRadius: 12 }}>
              <div style={{ color: 'var(--ink-muted)', fontSize: 10 }}>FREE</div>
              <strong>{formatBytes(telemetry.memory.freeBytes)}</strong>
            </div>
          </div>

          {/* Fans & Cooling */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 8, marginTop: 2 }}>
            {telemetry.fans.map((fan) => (
              <div
                key={fan.id}
                className="liquid-glass-subtle"
                style={{ borderRadius: 12, padding: '8px 10px', display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 12 }}>
                  <motion.div
                    animate={{ rotate: 360 }}
                    transition={{ repeat: Infinity, duration: Math.max(0.6, 2600 / Math.max(300, fan.rpm)), ease: 'linear' }}
                    style={{ display: 'grid', placeItems: 'center' }}
                  >
                    <Fan size={14} />
                  </motion.div>
                  <span>{fan.label}</span>
                </div>
                <strong className="mono" style={{ fontSize: 11.5 }}>{fan.rpm} RPM</strong>
              </div>
            ))}
          </div>
        </div>
      </div>

      {/* GPUs, Disks & Host Network Interfaces */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: 12, paddingBottom: 8 }}>
        <div className="liquid-glass specular-card" style={{ borderRadius: 20, padding: 16 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 13.5, fontWeight: 750, marginBottom: 10 }}>
            <HardDrive size={15} /> Storage &amp; Filesystems
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 9 }}>
            {telemetry.disks.map((d) => (
              <div key={d.mount} className="liquid-glass-subtle" style={{ borderRadius: 13, padding: 10 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12 }}>
                  <strong className="mono">{d.mount}</strong>
                  <span className="mono" style={{ color: 'var(--ink-muted)' }}>
                    {formatBytes(d.usedBytes)} / {formatBytes(d.totalBytes)} ({d.usedPercent}%)
                  </span>
                </div>
                <div style={{ height: 6, borderRadius: 999, background: 'rgba(130, 120, 170, 0.18)', marginTop: 6, overflow: 'hidden' }}>
                  <div
                    style={{
                      width: `${Math.min(100, d.usedPercent)}%`,
                      height: '100%',
                      borderRadius: 999,
                      background: d.usedPercent > 85 ? '#ecbeea' : '#c3ee79',
                    }}
                  />
                </div>
              </div>
            ))}
          </div>
        </div>

        <div className="liquid-glass specular-card" style={{ borderRadius: 20, padding: 16 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 13.5, fontWeight: 750, marginBottom: 10 }}>
            <Network size={15} /> Host Network Interfaces
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {telemetry.networkInterfaces.map((nic) => (
              <div
                key={nic.iface}
                className="liquid-glass-subtle mono"
                style={{ borderRadius: 13, padding: 10, fontSize: 11.5, display: 'flex', justifyContent: 'space-between', gap: 8 }}
              >
                <div>
                  <strong>{nic.iface}</strong>
                  <div style={{ color: 'var(--ink-muted)', fontSize: 10.5 }}>{nic.ip4}</div>
                </div>
                <div style={{ textAlign: 'right' }}>
                  <div>↓ {formatBps(nic.rxBps)}</div>
                  <div style={{ color: 'var(--ink-muted)' }}>↑ {formatBps(nic.txBps)}</div>
                </div>
              </div>
            ))}
            {telemetry.gpus.length > 0 && (
              <div style={{ marginTop: 6 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12.5, fontWeight: 750, marginBottom: 6 }}>
                  <MonitorCheck size={14} /> Graphics Adapters
                </div>
                {telemetry.gpus.map((g, i) => (
                  <div key={i} className="liquid-glass-subtle mono" style={{ borderRadius: 12, padding: 9, fontSize: 11.5 }}>
                    <strong>{g.name}</strong>
                    <div style={{ color: 'var(--ink-muted)', marginTop: 2 }}>
                      VRAM: {g.memoryTotalMB} MB · Util: {g.utilizationPercent}%
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
      </div>
    </div>
  );
}
