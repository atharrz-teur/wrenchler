import { motion } from 'framer-motion';
import {
  ArrowDownUp,
  ArrowUpCircle,
  Box,
  CheckCircle2,
  Columns2,
  Columns3,
  Cpu,
  HardDrive,
  MemoryStick,
  RefreshCw,
  Search,
  Server,
  SlidersHorizontal,
  Sparkles,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  ContainerSummary,
  ContainerUpdateInfo,
  DeviceTelemetry,
  DockerDiskUsageReport,
  HostHealthStatus,
} from '../../../shared/types';
import { formatBps, formatBytes, formatRelativeCreated } from '../api/client';
import { computeDockerOverviewMetrics, formatMemoryGb } from '../utils/dockerMetrics';

interface HostOverviewProps {
  containers: ContainerSummary[];
  telemetry: DeviceTelemetry | null;
  diskReport: DockerDiskUsageReport | null;
  dockerConnected: boolean;
  hosts: HostHealthStatus[];
  updatesMap: Record<string, ContainerUpdateInfo>;
  checkingUpdates: boolean;
  updatingId: string | null;
  onCheckUpdates: () => void;
  onUpdateContainer: (id: string) => void;
  onSelectContainer: (id: string) => void;
  onToggleSplit: (id: string) => void;
  onInspect: (id: string) => void;
  onOpenExplorer: () => void;
  onOpenCommandPalette: () => void;
}

type SortKey = 'name' | 'created' | 'cpu' | 'memory' | 'network' | 'diskio' | 'disk';
type OptionalColumn = 'created' | 'uptime' | 'cpu' | 'memory' | 'network' | 'diskio' | 'disk';

function BarHistogram({
  values,
  max,
  color,
  height = 44,
}: {
  values: number[];
  max: number;
  color: string;
  height?: number;
}) {
  const target = height < 24 ? 18 : 60;
  const padded = useMemo(() => {
    if (values.length >= target) return values.slice(-target);
    return [...Array(target - values.length).fill(0), ...values];
  }, [values, target]);

  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'flex-end',
        gap: height < 24 ? 1.5 : 2.5,
        height,
        marginTop: height < 24 ? 0 : 12,
        width: height < 24 ? 66 : '100%',
      }}
    >
      {padded.map((v, idx) => {
        const pct = v <= 0 ? 8 : Math.max(10, Math.min(100, (v / Math.max(1, max)) * 100));
        return (
          <div
            key={idx}
            style={{
              flex: 1,
              height: `${pct}%`,
              borderRadius: '2px 2px 1px 1px',
              background: color,
              opacity: v <= 0 ? 0.2 : 0.88,
              transition: 'height 0.35s ease',
            }}
          />
        );
      })}
    </div>
  );
}

export function HostOverview({
  containers,
  telemetry,
  diskReport,
  dockerConnected,
  hosts,
  updatesMap,
  checkingUpdates,
  updatingId,
  onCheckUpdates,
  onUpdateContainer,
  onSelectContainer,
  onToggleSplit,
  onInspect,
  onOpenExplorer,
  onOpenCommandPalette,
}: HostOverviewProps) {
  const [query, setQuery] = useState('');
  const [sortKey, setSortKey] = useState<SortKey>('name');
  const [sortAsc, setSortAsc] = useState(true);
  const [onlyRunning, setOnlyRunning] = useState(false);
  const [showColsMenu, setShowColsMenu] = useState(false);
  const [visibleCols, setVisibleCols] = useState<Record<OptionalColumn, boolean>>({
    created: true,
    uptime: true,
    cpu: true,
    memory: true,
    network: true,
    diskio: true,
    disk: true,
  });
  const [pageSize, setPageSize] = useState<number>(15);
  const [page, setPage] = useState<number>(1);

  // Track rolling 18-sample CPU & Memory series per container for row sparklines
  const rowHistoryRef = useRef<Map<string, { cpu: number[]; mem: number[] }>>(new Map());
  const dockerHistoryRef = useRef<{ cpu: number[]; memBytes: number[] }>({ cpu: [], memBytes: [] });

  const dockerMetrics = useMemo(
    () => computeDockerOverviewMetrics(containers, telemetry, diskReport),
    [containers, telemetry, diskReport]
  );

  useEffect(() => {
    const map = rowHistoryRef.current;
    for (const c of containers) {
      const rec = map.get(c.id) ?? { cpu: [], mem: [] };
      rec.cpu.push(c.stats.cpuPercent);
      rec.mem.push(c.stats.memoryPercent);
      if (rec.cpu.length > 18) rec.cpu.shift();
      if (rec.mem.length > 18) rec.mem.shift();
      map.set(c.id, rec);
    }

    const dHist = dockerHistoryRef.current;
    dHist.cpu.push(dockerMetrics.dockerCpuPercent);
    dHist.memBytes.push(dockerMetrics.dockerMemBytes);
    if (dHist.cpu.length > 60) dHist.cpu.shift();
    if (dHist.memBytes.length > 60) dHist.memBytes.shift();
  }, [containers, dockerMetrics.dockerCpuPercent, dockerMetrics.dockerMemBytes]);

  const toggleSort = (key: SortKey) => {
    if (sortKey === key) {
      setSortAsc((v) => !v);
    } else {
      setSortKey(key);
      setSortAsc(key === 'name');
    }
  };

  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = containers.filter((c) => {
      if (onlyRunning && c.state !== 'running') return false;
      if (!q) return true;
      return (
        c.name.toLowerCase().includes(q) ||
        c.image.toLowerCase().includes(q) ||
        (c.stack ?? '').toLowerCase().includes(q)
      );
    });

    list.sort((a, b) => {
      let cmp = 0;
      switch (sortKey) {
        case 'name':
          cmp = a.name.localeCompare(b.name);
          break;
        case 'created':
          cmp = a.created - b.created;
          break;
        case 'cpu':
          cmp = a.stats.cpuPercent - b.stats.cpuPercent;
          break;
        case 'memory':
          cmp = a.stats.memoryUsageBytes - b.stats.memoryUsageBytes;
          break;
        case 'network':
          cmp =
            a.stats.netRxRateBps +
            a.stats.netTxRateBps -
            (b.stats.netRxRateBps + b.stats.netTxRateBps);
          break;
        case 'diskio':
          cmp =
            (a.stats.blockReadRateBps ?? 0) +
            (a.stats.blockWriteRateBps ?? 0) -
            ((b.stats.blockReadRateBps ?? 0) + (b.stats.blockWriteRateBps ?? 0));
          break;
        case 'disk':
          cmp = (a.diskRwBytes ?? 0) - (b.diskRwBytes ?? 0);
          break;
      }
      return sortAsc ? cmp : -cmp;
    });
    return list;
  }, [containers, query, onlyRunning, sortKey, sortAsc]);

  const totalPages = Math.max(1, Math.ceil(rows.length / pageSize));
  const safePage = Math.min(page, totalPages);
  const pagedRows = useMemo(() => {
    const start = (safePage - 1) * pageSize;
    return rows.slice(start, start + pageSize);
  }, [rows, safePage, pageSize]);

  const dockerCpuSeries =
    dockerHistoryRef.current.cpu.length > 0
      ? dockerHistoryRef.current.cpu
      : [dockerMetrics.dockerCpuPercent];
  const avgDockerCpu =
    dockerCpuSeries.reduce((a, b) => a + b, 0) / Math.max(1, dockerCpuSeries.length);
  const pkDockerCpu = Math.max(...dockerCpuSeries, dockerMetrics.dockerCpuPercent);

  const dockerMemSeries =
    dockerHistoryRef.current.memBytes.length > 0
      ? dockerHistoryRef.current.memBytes
      : [dockerMetrics.dockerMemBytes];
  const avgDockerMemBytes =
    dockerMemSeries.reduce((a, b) => a + b, 0) / Math.max(1, dockerMemSeries.length);
  const pkDockerMemBytes = Math.max(...dockerMemSeries, dockerMetrics.dockerMemBytes);

  const dockerDiskPct = dockerMetrics.dockerDiskPercent;
  const reclaimableBytes = diskReport?.reclaimableBytes ?? 0;

  return (
    <div style={{ height: '100%', overflowY: 'auto', paddingRight: 4 }}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 14, paddingBottom: 14 }}>
        {/* HOSTS Section + Ctrl+K bar */}
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, paddingLeft: 4, flexWrap: 'wrap' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span style={{ fontSize: 11.5, fontWeight: 800, letterSpacing: '0.07em', color: 'var(--ink-muted)' }}>
              HOSTS
            </span>
            <span
              className="mono"
              style={{
                fontSize: 10.5,
                fontWeight: 700,
                padding: '2px 7px',
                borderRadius: 999,
                background: 'var(--pill-active-bg)',
                border: '1px solid var(--glass-border)',
              }}
            >
              {Math.max(1, hosts.length)}
            </span>
          </div>

          <button
            type="button"
            className="glass-btn"
            onClick={onOpenCommandPalette}
            style={{ fontSize: 12, padding: '5px 12px', gap: 12 }}
          >
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, color: 'var(--ink-muted)' }}>
              <Search size={12} /> Search containers...
            </span>
            <span className="mono" style={{ fontSize: 10, padding: '1px 6px', borderRadius: 6, background: 'var(--code-bg)' }}>
              Ctrl K
            </span>
          </button>
        </div>

        {/* Host Summary & Two Hero Cards */}
        <motion.section
          initial={{ opacity: 0, y: 10 }}
          animate={{ opacity: 1, y: 0 }}
          className="liquid-glass"
          style={{ borderRadius: 22, padding: 16, display: 'flex', flexDirection: 'column', gap: 14 }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 11, flexWrap: 'wrap' }}>
              <div
                style={{
                  width: 34,
                  height: 34,
                  borderRadius: 11,
                  background: 'linear-gradient(135deg, rgba(157, 231, 226, 0.72), rgba(215, 169, 236, 0.72))',
                  border: '1px solid var(--glass-border)',
                  display: 'grid',
                  placeItems: 'center',
                }}
              >
                <Server size={17} />
              </div>
              <span style={{ fontSize: 16.5, fontWeight: 800 }}>
                {telemetry?.host.hostname ?? 'local-host'}
              </span>
              <span className="mono" style={{ fontSize: 12, color: 'var(--ink-muted)' }}>
                {containers.length} containers ·{' '}
                {telemetry?.host.dockerVersion
                  ? `Docker ${telemetry.host.dockerVersion}`
                  : dockerConnected
                    ? 'Docker Engine'
                    : 'Docker Disconnected'}
              </span>
            </div>

            <button
              type="button"
              onClick={onOpenExplorer}
              className="glass-btn"
              style={{ borderRadius: 14, padding: '7px 12px', gap: 10, background: 'var(--glass-bg-elevated)' }}
              title={`Docker Disk ${formatBytes(dockerMetrics.dockerDiskBytes)} / ${formatBytes(dockerMetrics.hostDiskTotalBytes)} — Click to open Reclaimable Space Explorer`}
            >
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
                <HardDrive size={13} /> Docker Disk
              </span>
              <span style={{ width: 44, height: 6, borderRadius: 999, background: 'rgba(130, 120, 170, 0.22)', overflow: 'hidden', display: 'inline-block' }}>
                <span style={{ display: 'block', height: '100%', width: `${Math.min(100, dockerDiskPct)}%`, background: 'linear-gradient(90deg, #9de7e2, #c3ee79)' }} />
              </span>
              <span className="mono" style={{ fontWeight: 700, fontSize: 12 }}>{dockerDiskPct.toFixed(1)}%</span>
              <span style={{ opacity: 0.4 }}>·</span>
              <span
                className="mono"
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 5,
                  padding: '2px 8px',
                  borderRadius: 999,
                  fontSize: 11.5,
                  fontWeight: 750,
                  background: reclaimableBytes > 0 ? 'rgba(249, 243, 120, 0.42)' : 'rgba(157, 231, 226, 0.26)',
                  border: '1px solid var(--glass-border)',
                }}
              >
                <Sparkles size={11} />
                Reclaimable {formatBytes(reclaimableBytes)}
              </span>
            </button>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(290px, 1fr))', gap: 12 }}>
            <div className="liquid-glass-subtle specular-card" style={{ borderRadius: 18, padding: 14 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12.5, fontWeight: 700, color: 'var(--accent-mint)' }}>
                  <Cpu size={14} /> Docker CPU
                </span>
                <span className="mono" style={{ fontSize: 11.5, color: 'var(--ink-muted)' }}>
                  {dockerMetrics.runningCount}/{containers.length} running · {dockerMetrics.cores} cores
                </span>
              </div>
              <div style={{ fontSize: 24, fontWeight: 800, marginTop: 4 }}>
                {dockerMetrics.dockerCpuPercent.toFixed(1)}%
              </div>
              <div className="mono" style={{ fontSize: 11, color: 'var(--ink-muted)', marginTop: 1 }}>
                avg {avgDockerCpu.toFixed(1)}% · pk {pkDockerCpu.toFixed(1)}%
              </div>
              <BarHistogram values={dockerCpuSeries} max={100} color="#9de7e2" />
            </div>

            <div className="liquid-glass-subtle specular-card" style={{ borderRadius: 18, padding: 14 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12.5, fontWeight: 700, color: 'var(--accent-lemon)' }}>
                  <MemoryStick size={14} /> Docker Memory
                </span>
                <span className="mono" style={{ fontSize: 11.5, color: 'var(--ink-muted)' }}>
                  {formatMemoryGb(dockerMetrics.hostMemTotalBytes)}
                </span>
              </div>
              <div style={{ fontSize: 24, fontWeight: 800, marginTop: 4 }}>
                {formatMemoryGb(dockerMetrics.dockerMemBytes)}
              </div>
              <div className="mono" style={{ fontSize: 11, color: 'var(--ink-muted)', marginTop: 1 }}>
                avg {formatMemoryGb(avgDockerMemBytes)} · pk {formatMemoryGb(pkDockerMemBytes)}
              </div>
              <BarHistogram values={dockerMemSeries} max={dockerMetrics.hostMemTotalBytes} color="#f9f378" />
            </div>
          </div>
        </motion.section>

        {/* CONTAINERS Header + Controls */}
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap', padding: '2px 4px', position: 'relative' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span style={{ fontSize: 11.5, fontWeight: 800, letterSpacing: '0.07em', color: 'var(--ink-muted)' }}>
              CONTAINERS
            </span>
            <span className="mono" style={{ fontSize: 10.5, fontWeight: 700, padding: '2px 7px', borderRadius: 999, background: 'var(--pill-active-bg)', border: '1px solid var(--glass-border)' }}>
              {rows.length}
            </span>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <div style={{ position: 'relative', width: 210 }}>
              <Search size={13} style={{ position: 'absolute', left: 10, top: '50%', transform: 'translateY(-50%)', color: 'var(--ink-muted)', pointerEvents: 'none' }} />
              <input
                className="glass-input"
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setPage(1);
                }}
                placeholder="Filter table..."
                style={{ paddingLeft: 30, paddingTop: 5, paddingBottom: 5, fontSize: 12 }}
              />
            </div>

            <button
              type="button"
              className="glass-btn"
              disabled={checkingUpdates || !dockerConnected}
              onClick={onCheckUpdates}
              style={{ padding: '5px 10px', fontSize: 11.5 }}
            >
              <RefreshCw size={12} />
              {checkingUpdates ? 'Checking...' : 'Check Updates'}
            </button>

            <button
              type="button"
              className={`glass-btn ${showColsMenu ? 'active' : ''}`}
              onClick={() => setShowColsMenu((v) => !v)}
              style={{ padding: '5px 10px', fontSize: 11.5 }}
            >
              <Columns3 size={12} /> Columns
            </button>

            <button
              type="button"
              className={`glass-btn ${onlyRunning ? 'active' : ''}`}
              onClick={() => setOnlyRunning((v) => !v)}
              style={{ padding: '5px 10px', fontSize: 11.5 }}
            >
              <Box size={12} />
              {onlyRunning ? 'Running only' : 'All containers'}
            </button>
          </div>

          {showColsMenu && (
            <div
              className="liquid-glass-elevated"
              style={{
                position: 'absolute',
                right: 4,
                top: 36,
                zIndex: 25,
                borderRadius: 14,
                padding: 10,
                display: 'flex',
                flexDirection: 'column',
                gap: 5,
                width: 180,
              }}
            >
              {(Object.keys(visibleCols) as OptionalColumn[]).map((col) => (
                <button
                  key={col}
                  type="button"
                  className={`glass-btn ${visibleCols[col] ? 'active' : ''}`}
                  style={{ justifyContent: 'space-between', padding: '4px 8px', fontSize: 11.5, textTransform: 'capitalize' }}
                  onClick={() => setVisibleCols((prev) => ({ ...prev, [col]: !prev[col] }))}
                >
                  <span>{col}</span>
                  <span>{visibleCols[col] ? '✓' : ''}</span>
                </button>
              ))}
            </div>
          )}
        </div>

        {/* Containers Table */}
        <div className="liquid-glass" style={{ borderRadius: 22, overflow: 'hidden' }}>
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12.5, minWidth: 740 }}>
              <thead>
                <tr style={{ borderBottom: '1px solid var(--glass-border)', color: 'var(--ink-muted)', fontSize: 10.5, fontWeight: 750, textTransform: 'uppercase', letterSpacing: '0.06em', textAlign: 'left' }}>
                  <th onClick={() => toggleSort('name')} style={{ padding: '11px 12px', cursor: 'pointer', whiteSpace: 'nowrap' }}>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                      Container Name {sortKey === 'name' && <ArrowDownUp size={11} />}
                    </span>
                  </th>
                  {visibleCols.created && (
                    <th onClick={() => toggleSort('created')} style={{ padding: '11px 12px', cursor: 'pointer', whiteSpace: 'nowrap' }}>
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                        Created {sortKey === 'created' && <ArrowDownUp size={11} />}
                      </span>
                    </th>
                  )}
                  {visibleCols.uptime && <th style={{ padding: '11px 12px', whiteSpace: 'nowrap' }}>Uptime</th>}
                  {visibleCols.cpu && (
                    <th onClick={() => toggleSort('cpu')} style={{ padding: '11px 12px', cursor: 'pointer', whiteSpace: 'nowrap' }}>
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                        Avg. CPU {sortKey === 'cpu' && <ArrowDownUp size={11} />}
                      </span>
                    </th>
                  )}
                  {visibleCols.memory && (
                    <th onClick={() => toggleSort('memory')} style={{ padding: '11px 12px', cursor: 'pointer', whiteSpace: 'nowrap' }}>
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                        Avg. Memory {sortKey === 'memory' && <ArrowDownUp size={11} />}
                      </span>
                    </th>
                  )}
                  {visibleCols.network && (
                    <th onClick={() => toggleSort('network')} style={{ padding: '11px 12px', cursor: 'pointer', whiteSpace: 'nowrap' }}>
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                        Network {sortKey === 'network' && <ArrowDownUp size={11} />}
                      </span>
                    </th>
                  )}
                  {visibleCols.diskio && (
                    <th onClick={() => toggleSort('diskio')} style={{ padding: '11px 12px', cursor: 'pointer', whiteSpace: 'nowrap' }}>
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                        Disk I/O {sortKey === 'diskio' && <ArrowDownUp size={11} />}
                      </span>
                    </th>
                  )}
                  {visibleCols.disk && (
                    <th onClick={() => toggleSort('disk')} style={{ padding: '11px 12px', cursor: 'pointer', whiteSpace: 'nowrap' }}>
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                        Disk {sortKey === 'disk' && <ArrowDownUp size={11} />}
                      </span>
                    </th>
                  )}
                  <th style={{ padding: '11px 12px', textAlign: 'right' }}>Actions</th>
                </tr>
              </thead>
              <tbody>
                {pagedRows.map((c) => {
                  const isRunning = c.state === 'running';
                  const hist = rowHistoryRef.current.get(c.id);
                  return (
                    <tr
                      key={c.id}
                      onClick={() => onSelectContainer(c.id)}
                      style={{ borderBottom: '1px solid rgba(140, 120, 175, 0.09)', cursor: 'pointer', transition: 'background 0.18s ease' }}
                      onMouseEnter={(e) => {
                        e.currentTarget.style.background = 'var(--glass-bg-subtle)';
                      }}
                      onMouseLeave={(e) => {
                        e.currentTarget.style.background = 'transparent';
                      }}
                    >
                      <td style={{ padding: '10px 12px' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 9 }}>
                          <span
                            className={isRunning ? 'status-pulse' : undefined}
                            style={{ width: 8, height: 8, borderRadius: '50%', flexShrink: 0, background: isRunning ? 'var(--status-ok)' : 'var(--ink-muted)' }}
                          />
                          <div>
                            <div style={{ fontWeight: 700, display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                              <span>{c.name}</span>
                              {updatesMap[c.id]?.status === 'update_available' && (
                                <span className="mono" style={{ fontSize: 9.5, fontWeight: 750, padding: '1px 6px', borderRadius: 999, background: 'rgba(249, 243, 120, 0.45)', border: '1px solid var(--glass-border)' }}>
                                  UPDATE
                                </span>
                              )}
                              {updatesMap[c.id]?.status === 'up_to_date' && (
                                <CheckCircle2 size={12} style={{ color: 'var(--status-ok)', opacity: 0.85 }} aria-label="Up to date" />
                              )}
                            </div>
                            <div className="mono" style={{ fontSize: 10.8, color: 'var(--ink-muted)' }}>
                              {c.image}
                            </div>
                          </div>
                        </div>
                      </td>

                      {visibleCols.created && (
                        <td className="mono" style={{ padding: '10px 12px', fontSize: 11.5, color: 'var(--ink-secondary)', whiteSpace: 'nowrap' }}>
                          {formatRelativeCreated(c.created)}
                        </td>
                      )}

                      {visibleCols.uptime && (
                        <td className="mono" style={{ padding: '10px 12px', fontSize: 11.5, color: 'var(--ink-secondary)', whiteSpace: 'nowrap' }}>
                          {c.status}
                        </td>
                      )}

                      {visibleCols.cpu && (
                        <td style={{ padding: '10px 12px', whiteSpace: 'nowrap' }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                            <BarHistogram values={hist?.cpu ?? [c.stats.cpuPercent]} max={100} color={c.stats.cpuPercent > 75 ? '#ecbeea' : '#c3ee79'} height={16} />
                            <span className="mono" style={{ fontSize: 11.5, fontWeight: 650 }}>
                              {c.stats.cpuPercent.toFixed(1)}%
                            </span>
                          </div>
                        </td>
                      )}

                      {visibleCols.memory && (
                        <td style={{ padding: '10px 12px', whiteSpace: 'nowrap' }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                            <BarHistogram values={hist?.mem ?? [c.stats.memoryPercent]} max={100} color="#9de7e2" height={16} />
                            <span className="mono" style={{ fontSize: 11.5, fontWeight: 650 }}>
                              {formatBytes(c.stats.memoryUsageBytes)}
                            </span>
                          </div>
                        </td>
                      )}

                      {visibleCols.network && (
                        <td className="mono" style={{ padding: '10px 12px', fontSize: 11, color: 'var(--ink-secondary)', whiteSpace: 'nowrap' }}>
                          <div>↓ {formatBps(c.stats.netRxRateBps)}</div>
                          <div style={{ color: 'var(--ink-muted)' }}>↑ {formatBps(c.stats.netTxRateBps)}</div>
                        </td>
                      )}

                      {visibleCols.diskio && (
                        <td className="mono" style={{ padding: '10px 12px', fontSize: 11, color: 'var(--ink-secondary)', whiteSpace: 'nowrap' }}>
                          <div>↓ {formatBps(c.stats.blockReadRateBps ?? 0)}</div>
                          <div style={{ color: 'var(--ink-muted)' }}>↑ {formatBps(c.stats.blockWriteRateBps ?? 0)}</div>
                        </td>
                      )}

                      {visibleCols.disk && (
                        <td className="mono" style={{ padding: '10px 12px', fontSize: 11.5, fontWeight: 650, whiteSpace: 'nowrap' }}>
                          {formatBytes(c.diskRwBytes ?? 0)}
                        </td>
                      )}

                      <td style={{ padding: '10px 12px', textAlign: 'right', whiteSpace: 'nowrap' }} onClick={(e) => e.stopPropagation()}>
                        <div style={{ display: 'inline-flex', gap: 4 }}>
                          {updatesMap[c.id]?.isOpenSource && (
                            <button
                              type="button"
                              className={`glass-btn ${updatesMap[c.id]?.status === 'update_available' ? 'active' : ''}`}
                              title={`Update ${c.name}`}
                              disabled={updatingId === c.id}
                              style={{ padding: 5, borderRadius: 8 }}
                              onClick={() => onUpdateContainer(c.id)}
                            >
                              <ArrowUpCircle size={12} />
                            </button>
                          )}
                          <button type="button" className="glass-btn" title="Add to split logs" style={{ padding: 5, borderRadius: 8 }} onClick={() => onToggleSplit(c.id)}>
                            <Columns2 size={12} />
                          </button>
                          <button type="button" className="glass-btn" title="Inspect & Shell" style={{ padding: 5, borderRadius: 8 }} onClick={() => onInspect(c.id)}>
                            <SlidersHorizontal size={12} />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {/* Pagination Footer */}
          <div style={{ padding: '10px 14px', borderTop: '1px solid var(--glass-border)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11.5, color: 'var(--ink-muted)' }}>
              <span>Rows per page:</span>
              {[15, 30, 100].map((sz) => (
                <button
                  key={sz}
                  type="button"
                  className={`glass-btn ${pageSize === sz ? 'active' : ''}`}
                  style={{ padding: '3px 8px', fontSize: 11 }}
                  onClick={() => {
                    setPageSize(sz);
                    setPage(1);
                  }}
                >
                  {sz === 100 ? 'All' : sz}
                </button>
              ))}
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
              {Array.from({ length: totalPages }, (_, i) => i + 1).map((p) => (
                <button
                  key={p}
                  type="button"
                  className={`glass-btn ${safePage === p ? 'active' : ''}`}
                  style={{ padding: '3px 9px', fontSize: 11 }}
                  onClick={() => setPage(p)}
                >
                  {p}
                </button>
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
