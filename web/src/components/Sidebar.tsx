import { AnimatePresence, motion } from 'framer-motion';
import {
  ChevronDown,
  Columns2,
  Container,
  Layers,
  Merge,
  Search,
  Server,
  SlidersHorizontal,
} from 'lucide-react';
import { useMemo, useState } from 'react';
import type { ContainerSummary, ContainerUpdateInfo, HostHealthStatus } from '../../../shared/types';
import { formatBytes } from '../api/client';

interface SidebarProps {
  containers: ContainerSummary[];
  dockerConnected: boolean;
  hosts: HostHealthStatus[];
  activeHostId: string;
  onChangeHost: (hostId: string) => void;
  updatesMap: Record<string, ContainerUpdateInfo>;
  selectedIds: string[];
  showStoppedDefault: boolean;
  onSelectSingle: (id: string) => void;
  onToggleSplit: (id: string) => void;
  onMergeStack: (ids: string[], label: string) => void;
  onMergeAll: () => void;
  onOpenCommandPalette: () => void;
  onInspect: (id: string) => void;
  onGoHome: () => void;
  collapsed: boolean;
}

export function Sidebar({
  containers,
  dockerConnected,
  hosts,
  activeHostId,
  onChangeHost,
  updatesMap,
  selectedIds,
  showStoppedDefault,
  onSelectSingle,
  onToggleSplit,
  onMergeStack,
  onMergeAll,
  onOpenCommandPalette,
  onInspect,
  onGoHome,
  collapsed,
}: SidebarProps) {
  const [search, setSearch] = useState('');
  const [onlyRunning, setOnlyRunning] = useState(!showStoppedDefault);
  const [collapsedStacks, setCollapsedStacks] = useState<Record<string, boolean>>({});

  const grouped = useMemo(() => {
    const q = search.trim().toLowerCase();
    const filtered = containers.filter((c) => {
      if (onlyRunning && c.state !== 'running') return false;
      if (!q) return true;
      return (
        c.name.toLowerCase().includes(q) ||
        c.image.toLowerCase().includes(q) ||
        (c.stack ?? '').toLowerCase().includes(q)
      );
    });

    const groups = new Map<string, ContainerSummary[]>();
    for (const c of filtered) {
      const key = c.stack || 'standalone';
      const arr = groups.get(key) ?? [];
      arr.push(c);
      groups.set(key, arr);
    }
    return Array.from(groups.entries());
  }, [containers, search, onlyRunning]);

  const runningCount = containers.filter((c) => c.state === 'running').length;

  return (
    <AnimatePresence initial={false}>
      {!collapsed && (
        <motion.aside
          initial={{ width: 0, opacity: 0, x: -16 }}
          animate={{ width: 296, opacity: 1, x: 0 }}
          exit={{ width: 0, opacity: 0, x: -16 }}
          transition={{ type: 'spring', stiffness: 320, damping: 32 }}
          className="liquid-glass"
          style={{
            borderRadius: 22,
            display: 'flex',
            flexDirection: 'column',
            height: '100%',
            overflow: 'hidden',
            flexShrink: 0,
          }}
        >
          {/* Brand Header (click to return to Host Overview) */}
          <div
            onClick={onGoHome}
            title="Show Host & Containers Overview"
            style={{
              padding: '15px 16px 11px',
              borderBottom: '1px solid var(--glass-border)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 10,
              cursor: 'pointer',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 11 }}>
              <motion.div
                whileHover={{ rotate: -14, scale: 1.07 }}
                transition={{ type: 'spring', stiffness: 360, damping: 18 }}
                style={{
                  width: 38,
                  height: 38,
                  borderRadius: 12,
                  background:
                    'linear-gradient(135deg, rgba(215, 169, 236, 0.72), rgba(157, 231, 226, 0.6))',
                  border: '1px solid var(--glass-border)',
                  boxShadow: 'inset 0 1px 0 var(--glass-specular), 0 6px 16px -6px var(--glass-shadow)',
                  display: 'grid',
                  placeItems: 'center',
                  overflow: 'hidden',
                }}
              >
                <img
                  src="/wrenchler-nobg.png"
                  alt="Wrenchler Logo"
                  style={{ width: 28, height: 28, objectFit: 'contain' }}
                />
              </motion.div>
              <div>
                <div style={{ fontWeight: 800, fontSize: 16, letterSpacing: '-0.02em' }}>
                  Wrenchler
                </div>
                <div style={{ fontSize: 11, color: 'var(--ink-muted)', fontWeight: 600 }}>
                  {runningCount}/{containers.length} running · {dockerConnected ? 'Docker' : 'Offline'}
                </div>
              </div>
            </div>
            <span
              style={{
                fontSize: 10.5,
                fontWeight: 700,
                padding: '3px 8px',
                borderRadius: 999,
                background: 'rgba(157, 231, 226, 0.28)',
                border: '1px solid var(--glass-border)',
                color: 'var(--ink-primary)',
              }}
            >
              LOCAL
            </span>
          </div>

          {/* Host Switcher (when multi-host configured) */}
          {hosts.length > 1 && (
            <div style={{ padding: '8px 14px 0', display: 'flex', alignItems: 'center', gap: 6 }}>
              <Server size={13} style={{ color: 'var(--ink-muted)', flexShrink: 0 }} />
              <select
                className="glass-input"
                value={activeHostId}
                onChange={(e) => onChangeHost(e.target.value)}
                style={{ padding: '5px 8px', fontSize: 12, fontWeight: 650 }}
              >
                {hosts.map((h) => (
                  <option key={h.id} value={h.id}>
                    {h.name} ({h.containerCount})
                  </option>
                ))}
              </select>
            </div>
          )}

          {/* Search + Toolbar */}
          <div style={{ padding: '11px 14px 9px', display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div style={{ position: 'relative' }}>
              <Search
                size={14}
                style={{
                  position: 'absolute',
                  left: 11,
                  top: '50%',
                  transform: 'translateY(-50%)',
                  color: 'var(--ink-muted)',
                  pointerEvents: 'none',
                }}
              />
              <input
                className="glass-input"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Filter containers or stacks..."
                style={{ paddingLeft: 32, paddingRight: 44, paddingTop: 6, paddingBottom: 6, fontSize: 12.2 }}
              />
              <button
                type="button"
                onClick={onOpenCommandPalette}
                title="Quick Jump (Ctrl+K)"
                className="mono"
                style={{
                  position: 'absolute',
                  right: 6,
                  top: '50%',
                  transform: 'translateY(-50%)',
                  border: '1px solid var(--glass-border)',
                  background: 'var(--code-bg)',
                  color: 'var(--ink-muted)',
                  borderRadius: 6,
                  padding: '2px 5px',
                  fontSize: 10,
                  cursor: 'pointer',
                }}
              >
                ⌘K
              </button>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
              <button
                type="button"
                className={`glass-btn ${onlyRunning ? 'active' : ''}`}
                onClick={() => setOnlyRunning((v) => !v)}
                style={{ flex: 1, fontSize: 11, padding: '5px 8px' }}
              >
                <Container size={12} />
                {onlyRunning ? 'Running' : 'All states'}
              </button>
              <button
                type="button"
                className="glass-btn"
                onClick={onMergeAll}
                title="Merge all running host container logs into one stream"
                style={{ fontSize: 11, padding: '5px 9px' }}
              >
                <Merge size={12} />
                Merge Host
              </button>
            </div>
          </div>

          {/* Container Tree */}
          <div style={{ flex: 1, overflowY: 'auto', padding: '4px 10px 14px' }}>
            {grouped.length === 0 ? (
              <div style={{ padding: 24, textAlign: 'center', fontSize: 12.5, color: 'var(--ink-muted)' }}>
                No matching containers
              </div>
            ) : (
              grouped.map(([stack, items]) => {
                const isClosed = Boolean(collapsedStacks[stack]);
                return (
                  <div key={stack} style={{ marginBottom: 10 }}>
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        padding: '4px 6px',
                      }}
                    >
                      <button
                        type="button"
                        onClick={() =>
                          setCollapsedStacks((prev) => ({ ...prev, [stack]: !prev[stack] }))
                        }
                        style={{
                          flex: 1,
                          background: 'transparent',
                          border: 'none',
                          padding: '2px',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          color: 'var(--ink-muted)',
                          fontSize: 11,
                          fontWeight: 700,
                          textTransform: 'uppercase',
                          letterSpacing: '0.06em',
                          cursor: 'pointer',
                        }}
                      >
                        <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                          <Layers size={11} />
                          {stack} ({items.length})
                        </span>
                        <ChevronDown
                          size={13}
                          style={{
                            transform: isClosed ? 'rotate(-90deg)' : 'rotate(0deg)',
                            transition: 'transform 0.2s ease',
                          }}
                        />
                      </button>

                      {items.length > 1 && (
                        <button
                          type="button"
                          title={`Merge ${stack} logs`}
                          onClick={() =>
                            onMergeStack(
                              items.map((c) => c.id),
                              `Stack: ${stack} (${items.length})`
                            )
                          }
                          style={{
                            border: 'none',
                            background: 'transparent',
                            color: 'var(--ink-muted)',
                            cursor: 'pointer',
                            padding: '2px 4px',
                            marginLeft: 4,
                          }}
                        >
                          <Merge size={11} />
                        </button>
                      )}
                    </div>

                    {!isClosed && (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                        {items.map((c) => {
                          const active = selectedIds.includes(c.id);
                          const isRunning = c.state === 'running';
                          return (
                            <motion.div
                              key={c.id}
                              layout
                              whileHover={{ x: 2 }}
                              className="specular-card"
                              style={{
                                borderRadius: 13,
                                padding: '8px 9px',
                                background: active
                                  ? 'var(--pill-active-bg)'
                                  : 'var(--glass-bg-subtle)',
                                border: `1px solid ${active ? 'var(--pill-active-border)' : 'var(--glass-border)'}`,
                                boxShadow: active
                                  ? 'inset 0 1px 0 var(--glass-specular), 0 8px 18px -10px var(--glass-shadow)'
                                  : 'none',
                                cursor: 'pointer',
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'space-between',
                                gap: 6,
                              }}
                              onClick={() => onSelectSingle(c.id)}
                            >
                              <div style={{ minWidth: 0, flex: 1 }}>
                                <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
                                  <span
                                    className={isRunning ? 'status-pulse' : undefined}
                                    style={{
                                      width: 8,
                                      height: 8,
                                      borderRadius: '50%',
                                      flexShrink: 0,
                                      background: isRunning
                                        ? 'var(--status-ok)'
                                        : c.state === 'paused'
                                          ? 'var(--status-warn)'
                                          : 'var(--ink-muted)',
                                    }}
                                  />
                                  <span
                                    style={{
                                      fontSize: 12.8,
                                      fontWeight: 650,
                                      overflow: 'hidden',
                                      textOverflow: 'ellipsis',
                                      whiteSpace: 'nowrap',
                                    }}
                                  >
                                    {c.name}
                                  </span>
                                  {updatesMap[c.id]?.status === 'update_available' && (
                                    <span
                                      title={`Open-source image update available for ${c.image}`}
                                      style={{
                                        width: 7,
                                        height: 7,
                                        borderRadius: '50%',
                                        background: '#f9f378',
                                        border: '1px solid rgba(120,100,10,0.45)',
                                        flexShrink: 0,
                                      }}
                                    />
                                  )}
                                </div>
                                <div
                                  className="mono"
                                  style={{
                                    marginTop: 3,
                                    fontSize: 10.5,
                                    color: 'var(--ink-muted)',
                                    display: 'flex',
                                    gap: 8,
                                  }}
                                >
                                  <span>{c.stats.cpuPercent.toFixed(1)}% CPU</span>
                                  <span>{formatBytes(c.stats.memoryUsageBytes)}</span>
                                </div>
                              </div>

                              <div
                                style={{ display: 'flex', alignItems: 'center', gap: 3 }}
                                onClick={(e) => e.stopPropagation()}
                              >
                                <button
                                  type="button"
                                  title={active ? 'Remove from split view' : 'Add to split view'}
                                  onClick={() => onToggleSplit(c.id)}
                                  className={`glass-btn ${active && selectedIds.length > 1 ? 'active' : ''}`}
                                  style={{ padding: 5, borderRadius: 8 }}
                                >
                                  <Columns2 size={12} />
                                </button>
                                <button
                                  type="button"
                                  title="Inspect & Shell"
                                  onClick={() => onInspect(c.id)}
                                  className="glass-btn"
                                  style={{ padding: 5, borderRadius: 8 }}
                                >
                                  <SlidersHorizontal size={12} />
                                </button>
                              </div>
                            </motion.div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </div>
        </motion.aside>
      )}
    </AnimatePresence>
  );
}
