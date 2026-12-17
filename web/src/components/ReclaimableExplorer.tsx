import { AnimatePresence, motion } from 'framer-motion';
import {
  Box,
  Database,
  Folder,
  FolderOpen,
  Hammer,
  HardDrive,
  Layers,
  Lock,
  RefreshCw,
  Search,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import { useMemo, useState } from 'react';
import type {
  DockerDiskUsageReport,
  StorageCategory,
  StorageExplorerItem,
} from '../../../shared/types';
import { api, formatBytes, formatRelativeCreated } from '../api/client';
import { useGlassDialog } from './GlassDialog';

interface ReclaimableExplorerProps {
  open: boolean;
  hostname: string;
  report: DockerDiskUsageReport | null;
  onClose: () => void;
  onRefresh: () => Promise<void>;
}

type FolderNodeId =
  | 'all'
  | 'images_dangling'
  | 'images_unused'
  | 'images_active'
  | 'build_reclaimable'
  | 'build_active'
  | 'containers_stopped'
  | 'containers_all'
  | 'volumes_orphaned'
  | 'volumes_mounted';

interface FolderDef {
  id: FolderNodeId;
  label: string;
  group: string;
  filter: (item: StorageExplorerItem) => boolean;
}

const FOLDERS: FolderDef[] = [
  { id: 'all', label: 'All Docker Storage', group: 'Root', filter: () => true },
  {
    id: 'images_dangling',
    label: 'Dangling (<none>)',
    group: 'Images',
    filter: (i) => i.category === 'images' && Boolean(i.meta.dangling || i.name === '<none>:<none>'),
  },
  {
    id: 'images_unused',
    label: 'Unused Tagged',
    group: 'Images',
    filter: (i) => i.category === 'images' && i.reclaimable && i.name !== '<none>:<none>',
  },
  {
    id: 'images_active',
    label: 'Active In-Use',
    group: 'Images',
    filter: (i) => i.category === 'images' && !i.reclaimable,
  },
  {
    id: 'build_reclaimable',
    label: 'Reclaimable Cache',
    group: 'Build Cache',
    filter: (i) => i.category === 'build_cache' && i.reclaimable,
  },
  {
    id: 'build_active',
    label: 'Active Cache',
    group: 'Build Cache',
    filter: (i) => i.category === 'build_cache' && !i.reclaimable,
  },
  {
    id: 'containers_stopped',
    label: 'Stopped RW Junk',
    group: 'Containers',
    filter: (i) => i.category === 'containers' && i.reclaimable,
  },
  {
    id: 'containers_all',
    label: 'All RW Layers',
    group: 'Containers',
    filter: (i) => i.category === 'containers',
  },
  {
    id: 'volumes_orphaned',
    label: 'Orphaned Volumes',
    group: 'Volumes',
    filter: (i) => i.category === 'volumes' && i.reclaimable,
  },
  {
    id: 'volumes_mounted',
    label: 'Mounted Volumes',
    group: 'Volumes',
    filter: (i) => i.category === 'volumes' && !i.reclaimable,
  },
];

const CAT_COLORS: Record<StorageCategory, string> = {
  images: '#d7a9ec',
  build_cache: '#f9f378',
  volumes: '#9de7e2',
  containers: '#ecbeea',
};

const CAT_ICONS: Record<StorageCategory, typeof Layers> = {
  images: Layers,
  build_cache: Hammer,
  volumes: Database,
  containers: Box,
};

export function ReclaimableExplorer({
  open,
  hostname,
  report,
  onClose,
  onRefresh,
}: ReclaimableExplorerProps) {
  const dialog = useGlassDialog();
  const [folder, setFolder] = useState<FolderNodeId>('all');
  const [junkOnly, setJunkOnly] = useState(true);
  const [search, setSearch] = useState('');
  const [sortBy, setSortBy] = useState<'size' | 'age' | 'name'>('size');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [bannerMsg, setBannerMsg] = useState<string | null>(null);

  const activeFolder = FOLDERS.find((f) => f.id === folder) ?? FOLDERS[0];

  const items = useMemo(() => {
    const all = report?.items ?? [];
    const q = search.trim().toLowerCase();
    const list = all.filter((item) => {
      if (!activeFolder.filter(item)) return false;
      if (junkOnly && !item.reclaimable) return false;
      if (!q) return true;
      return (
        item.name.toLowerCase().includes(q) ||
        item.pathOrRef.toLowerCase().includes(q) ||
        item.reason.toLowerCase().includes(q)
      );
    });

    list.sort((a, b) => {
      if (sortBy === 'size') return (b.reclaimableBytes || b.sizeBytes) - (a.reclaimableBytes || a.sizeBytes);
      if (sortBy === 'age') return new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
      return a.name.localeCompare(b.name);
    });
    return list;
  }, [report, activeFolder, junkOnly, search, sortBy]);

  const folderCounts = useMemo(() => {
    const all = report?.items ?? [];
    const map = new Map<FolderNodeId, { count: number; bytes: number }>();
    for (const f of FOLDERS) {
      const matched = all.filter(f.filter);
      map.set(f.id, {
        count: matched.length,
        bytes: matched.reduce((sum, i) => sum + (i.reclaimable ? i.reclaimableBytes : i.sizeBytes), 0),
      });
    }
    return map;
  }, [report]);

  const handlePrune = async (
    target: 'all' | 'dangling_images' | StorageCategory,
    itemId?: string,
    label?: string
  ) => {
    const ok = await dialog.confirm({
      title: itemId ? 'Remove Unused Resource' : 'Reclaim Storage Space',
      message: itemId
        ? `Delete unused ${label ?? itemId}? Active/running resources are never touched.`
        : `Reclaim all unused items for "${label ?? target}"? Running containers and mounted volumes will remain untouched.`,
      confirmLabel: itemId ? 'Delete Item' : 'Reclaim All',
      cancelLabel: 'Cancel',
      tone: 'danger',
    });
    if (!ok) return;
    setBusyId(itemId ?? target);
    setBannerMsg(null);
    try {
      const res = await api.pruneDockerStorage(target, itemId);
      setBannerMsg(
        `Cleaned ${res.deletedCount} item(s) · Freed ${formatBytes(res.reclaimedBytes)}`
      );
      await onRefresh();
    } catch (err) {
      setBannerMsg(`Prune failed: ${(err as Error).message}`);
    } finally {
      setBusyId(null);
    }
  };

  const totalAll = Math.max(1, report?.totalBytes ?? 1);

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          onClick={onClose}
          style={{
            position: 'fixed',
            inset: 0,
            zIndex: 60,
            background: 'rgba(10, 8, 22, 0.44)',
            backdropFilter: 'blur(8px)',
            display: 'grid',
            placeItems: 'center',
            padding: 18,
          }}
        >
          <motion.div
            initial={{ opacity: 0, scale: 0.96, y: 14 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.96, y: 14 }}
            transition={{ type: 'spring', stiffness: 320, damping: 30 }}
            onClick={(e) => e.stopPropagation()}
            className="liquid-glass-elevated"
            style={{
              width: 'min(1080px, 100%)',
              height: 'min(760px, 90vh)',
              borderRadius: 24,
              display: 'flex',
              flexDirection: 'column',
              overflow: 'hidden',
            }}
          >
            {/* Header */}
            <div
              style={{
                padding: '15px 18px',
                borderBottom: '1px solid var(--glass-border)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 12,
                flexWrap: 'wrap',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 11 }}>
                <div
                  style={{
                    width: 40,
                    height: 40,
                    borderRadius: 13,
                    background: 'linear-gradient(135deg, rgba(249, 243, 120, 0.72), rgba(236, 190, 234, 0.72))',
                    border: '1px solid var(--glass-border)',
                    display: 'grid',
                    placeItems: 'center',
                  }}
                >
                  <HardDrive size={19} />
                </div>
                <div>
                  <div style={{ fontSize: 16, fontWeight: 800 }}>
                    Docker Storage &amp; Reclaimable Explorer
                  </div>
                  <div className="mono" style={{ fontSize: 11.5, color: 'var(--ink-muted)' }}>
                    docker://{hostname} · Total {formatBytes(report?.totalBytes ?? 0)} · Reclaimable Junk{' '}
                    <strong>{formatBytes(report?.reclaimableBytes ?? 0)}</strong>
                  </div>
                </div>
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <button
                  type="button"
                  className="glass-btn"
                  onClick={() => void onRefresh()}
                  title="Rescan Docker df"
                >
                  <RefreshCw size={13} /> Rescan
                </button>
                <button type="button" className="glass-btn" onClick={onClose}>
                  <X size={15} />
                </button>
              </div>
            </div>

            {/* Category Breakdown Bar */}
            {report && (
              <div
                style={{
                  padding: '12px 18px',
                  borderBottom: '1px solid var(--glass-border)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 9,
                }}
              >
                <div
                  style={{
                    height: 12,
                    borderRadius: 999,
                    overflow: 'hidden',
                    display: 'flex',
                    background: 'rgba(130, 120, 170, 0.18)',
                    border: '1px solid var(--glass-border)',
                  }}
                >
                  {(['images', 'build_cache', 'volumes', 'containers'] as StorageCategory[]).map((cat) => {
                    const pct = (report.categories[cat].totalBytes / totalAll) * 100;
                    if (pct <= 0) return null;
                    return (
                      <div
                        key={cat}
                        style={{
                          width: `${pct}%`,
                          background: CAT_COLORS[cat],
                        }}
                        title={`${cat}: ${formatBytes(report.categories[cat].totalBytes)}`}
                      />
                    );
                  })}
                </div>
                <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', fontSize: 11.5 }}>
                  {(['images', 'build_cache', 'volumes', 'containers'] as StorageCategory[]).map((cat) => {
                    const c = report.categories[cat];
                    return (
                      <div
                        key={cat}
                        className="liquid-glass-subtle mono"
                        style={{
                          padding: '5px 10px',
                          borderRadius: 11,
                          display: 'flex',
                          alignItems: 'center',
                          gap: 7,
                        }}
                      >
                        <span
                          style={{
                            width: 8,
                            height: 8,
                            borderRadius: '50%',
                            background: CAT_COLORS[cat],
                          }}
                        />
                        <span style={{ textTransform: 'capitalize' }}>{cat.replace('_', ' ')}</span>
                        <strong>{formatBytes(c.totalBytes)}</strong>
                        <span style={{ color: 'var(--ink-muted)' }}>
                          ({formatBytes(c.reclaimableBytes)} junk)
                        </span>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Two-Pane Explorer Body */}
            <div style={{ flex: 1, minHeight: 0, display: 'flex', overflow: 'hidden' }}>
              {/* Left Tree */}
              <aside
                style={{
                  width: 248,
                  borderRight: '1px solid var(--glass-border)',
                  padding: '12px 10px',
                  overflowY: 'auto',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 4,
                  flexShrink: 0,
                }}
              >
                {FOLDERS.map((f, idx) => {
                  const showGroup = idx === 0 || FOLDERS[idx - 1].group !== f.group;
                  const active = folder === f.id;
                  const stats = folderCounts.get(f.id) ?? { count: 0, bytes: 0 };
                  return (
                    <div key={f.id}>
                      {showGroup && (
                        <div
                          style={{
                            fontSize: 10,
                            fontWeight: 800,
                            textTransform: 'uppercase',
                            letterSpacing: '0.07em',
                            color: 'var(--ink-muted)',
                            padding: idx === 0 ? '2px 8px 4px' : '10px 8px 4px',
                          }}
                        >
                          {f.group}
                        </div>
                      )}
                      <button
                        type="button"
                        onClick={() => {
                          setFolder(f.id);
                          if (f.id.endsWith('active') || f.id.endsWith('mounted') || f.id === 'containers_all') {
                            setJunkOnly(false);
                          }
                        }}
                        className={`glass-btn ${active ? 'active' : ''}`}
                        style={{
                          width: '100%',
                          justifyContent: 'space-between',
                          padding: '7px 9px',
                          fontSize: 12,
                          borderRadius: 10,
                          background: active ? 'var(--pill-active-bg)' : 'transparent',
                          borderColor: active ? 'var(--pill-active-border)' : 'transparent',
                          boxShadow: active ? undefined : 'none',
                        }}
                      >
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
                          {active ? <FolderOpen size={13} /> : <Folder size={13} />}
                          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            {f.label}
                          </span>
                        </span>
                        <span className="mono" style={{ fontSize: 10.5, color: 'var(--ink-muted)' }}>
                          {stats.count}
                        </span>
                      </button>
                    </div>
                  );
                })}
              </aside>

              {/* Right Detail Pane */}
              <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
                {/* Toolbar */}
                <div
                  style={{
                    padding: '10px 14px',
                    borderBottom: '1px solid var(--glass-border)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 8,
                    flexWrap: 'wrap',
                  }}
                >
                  <div style={{ position: 'relative', flex: '1 1 200px' }}>
                    <Search
                      size={13}
                      style={{
                        position: 'absolute',
                        left: 10,
                        top: '50%',
                        transform: 'translateY(-50%)',
                        color: 'var(--ink-muted)',
                      }}
                    />
                    <input
                      className="glass-input mono"
                      value={search}
                      onChange={(e) => setSearch(e.target.value)}
                      placeholder="Filter by tag, path, cache ID, or reason..."
                      style={{ paddingLeft: 30, paddingTop: 5, paddingBottom: 5, fontSize: 12 }}
                    />
                  </div>

                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <button
                      type="button"
                      className={`glass-btn ${junkOnly ? 'active' : ''}`}
                      onClick={() => setJunkOnly((v) => !v)}
                      style={{ fontSize: 11.5, padding: '5px 10px' }}
                    >
                      <Sparkles size={12} />
                      {junkOnly ? 'Junk Only' : 'All Entries'}
                    </button>

                    {(['size', 'age', 'name'] as const).map((s) => (
                      <button
                        key={s}
                        type="button"
                        className={`glass-btn ${sortBy === s ? 'active' : ''}`}
                        onClick={() => setSortBy(s)}
                        style={{ fontSize: 11, padding: '5px 9px', textTransform: 'capitalize' }}
                      >
                        {s}
                      </button>
                    ))}
                  </div>
                </div>

                {bannerMsg && (
                  <div
                    className="mono"
                    style={{
                      padding: '7px 14px',
                      fontSize: 11.5,
                      background: 'rgba(195, 238, 121, 0.28)',
                      borderBottom: '1px solid var(--glass-border)',
                    }}
                  >
                    {bannerMsg}
                  </div>
                )}

                {/* Items List */}
                <div style={{ flex: 1, overflowY: 'auto', padding: 12, display: 'flex', flexDirection: 'column', gap: 7 }}>
                  {items.length === 0 ? (
                    <div style={{ padding: 36, textAlign: 'center', color: 'var(--ink-muted)', fontSize: 13 }}>
                      No matching items in "{activeFolder.label}"{junkOnly ? ' (reclaimable filter active)' : ''}.
                    </div>
                  ) : (
                    items.map((item) => {
                      const Icon = CAT_ICONS[item.category];
                      return (
                        <div
                          key={`${item.category}-${item.id}`}
                          className="liquid-glass-subtle"
                          style={{
                            borderRadius: 14,
                            padding: '10px 12px',
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: 12,
                          }}
                        >
                          <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10, minWidth: 0, flex: 1 }}>
                            <div
                              style={{
                                width: 32,
                                height: 32,
                                borderRadius: 10,
                                background: `${CAT_COLORS[item.category]}44`,
                                border: '1px solid var(--glass-border)',
                                display: 'grid',
                                placeItems: 'center',
                                flexShrink: 0,
                              }}
                            >
                              <Icon size={15} />
                            </div>
                            <div style={{ minWidth: 0 }}>
                              <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
                                <strong style={{ fontSize: 13, wordBreak: 'break-all' }}>{item.name}</strong>
                                <span
                                  className="mono"
                                  style={{
                                    fontSize: 10,
                                    fontWeight: 700,
                                    padding: '2px 7px',
                                    borderRadius: 999,
                                    background: item.reclaimable
                                      ? 'rgba(249, 243, 120, 0.36)'
                                      : 'rgba(157, 231, 226, 0.25)',
                                    border: '1px solid var(--glass-border)',
                                  }}
                                >
                                  {item.reclaimable ? 'RECLAIMABLE' : 'IN-USE'}
                                </span>
                              </div>
                              <div className="mono" style={{ fontSize: 11, color: 'var(--ink-muted)', marginTop: 2 }}>
                                {item.pathOrRef} · {item.reason} · {formatRelativeCreated(item.createdAt)}
                              </div>
                            </div>
                          </div>

                          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexShrink: 0 }}>
                            <div className="mono" style={{ textAlign: 'right' }}>
                              <div style={{ fontSize: 12.5, fontWeight: 800 }}>
                                {formatBytes(item.reclaimable ? item.reclaimableBytes : item.sizeBytes)}
                              </div>
                              {item.sharedBytes > 0 && (
                                <div style={{ fontSize: 10, color: 'var(--ink-muted)' }}>
                                  shared {formatBytes(item.sharedBytes)}
                                </div>
                              )}
                            </div>

                            {item.reclaimable ? (
                              <button
                                type="button"
                                className="glass-btn"
                                disabled={busyId !== null}
                                onClick={() => void handlePrune(item.category, item.id, item.name)}
                                title="Delete this unused item"
                                style={{ padding: 7 }}
                              >
                                <Trash2 size={13} />
                              </button>
                            ) : (
                              <span
                                title="Protected: currently in use"
                                style={{ padding: 7, color: 'var(--ink-muted)', display: 'grid', placeItems: 'center' }}
                              >
                                <Lock size={13} />
                              </span>
                            )}
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              </div>
            </div>

            {/* Footer Bulk Cleanup Bar */}
            <div
              style={{
                padding: '12px 18px',
                borderTop: '1px solid var(--glass-border)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 10,
                flexWrap: 'wrap',
              }}
            >
              <div style={{ display: 'flex', gap: 7, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="glass-btn"
                  disabled={busyId !== null}
                  onClick={() => void handlePrune('dangling_images', undefined, 'Dangling Images')}
                >
                  Prune Dangling Images
                </button>
                <button
                  type="button"
                  className="glass-btn"
                  disabled={busyId !== null}
                  onClick={() => void handlePrune('build_cache', undefined, 'Build Cache')}
                >
                  Prune Build Cache
                </button>
                <button
                  type="button"
                  className="glass-btn"
                  disabled={busyId !== null}
                  onClick={() => void handlePrune('volumes', undefined, 'Orphaned Volumes')}
                >
                  Prune Orphaned Volumes
                </button>
              </div>

              <button
                type="button"
                className="glass-btn active"
                disabled={busyId !== null || (report?.reclaimableBytes ?? 0) === 0}
                onClick={() => void handlePrune('all', undefined, 'All Unused Docker Junk')}
              >
                <Trash2 size={13} />
                Reclaim All Unused ({formatBytes(report?.reclaimableBytes ?? 0)})
              </button>
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
