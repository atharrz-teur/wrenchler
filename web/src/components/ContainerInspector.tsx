import { AnimatePresence, motion } from 'framer-motion';
import {
  ArrowUpCircle,
  CheckCircle2,
  Eye,
  EyeOff,
  ExternalLink,
  HardDrive,
  Network,
  Play,
  RefreshCw,
  RotateCw,
  Square,
  Terminal,
  X,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import type { ContainerDetail, ContainerUpdateInfo } from '../../../shared/types';
import { api, formatBps, formatBytes } from '../api/client';
import { useGlassDialog } from './GlassDialog';

interface ContainerInspectorProps {
  containerId: string | null;
  enableActions: boolean;
  enableShell: boolean;
  onClose: () => void;
  onActionDone: () => void;
  onOpenTerminal: (id: string, mode: 'shell' | 'attach') => void;
  onUpdatedContainer?: (newId: string) => void;
}

export function ContainerInspector({
  containerId,
  enableActions,
  enableShell,
  onClose,
  onActionDone,
  onOpenTerminal,
  onUpdatedContainer,
}: ContainerInspectorProps) {
  const dialog = useGlassDialog();
  const [detail, setDetail] = useState<ContainerDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [showEnvSecrets, setShowEnvSecrets] = useState(false);
  const [cmdInput, setCmdInput] = useState('ip addr');
  const [cmdHistory, setCmdHistory] = useState<Array<{ cmd: string; output: string; code: number }>>([]);
  const [runningCmd, setRunningCmd] = useState(false);
  const [updateInfo, setUpdateInfo] = useState<ContainerUpdateInfo | null>(null);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [updatingImage, setUpdatingImage] = useState(false);
  const [updateMsg, setUpdateMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!containerId) {
      setDetail(null);
      setUpdateInfo(null);
      setUpdateMsg(null);
      return;
    }
    let alive = true;
    setLoading(true);
    setCmdHistory([]);
    setUpdateMsg(null);
    api
      .getContainerDetail(containerId)
      .then((res) => {
        if (alive) setDetail(res.detail);
      })
      .catch(() => {
        if (alive) setDetail(null);
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    api
      .checkSingleUpdate(containerId)
      .then((info) => {
        if (alive) setUpdateInfo(info);
      })
      .catch(() => {
        if (alive) setUpdateInfo(null);
      });
    return () => {
      alive = false;
    };
  }, [containerId]);

  const handleCheckUpdate = async () => {
    if (!detail) return;
    setCheckingUpdate(true);
    setUpdateMsg(null);
    try {
      const info = await api.checkSingleUpdate(detail.id);
      setUpdateInfo(info);
    } catch (err) {
      setUpdateMsg((err as Error).message);
    } finally {
      setCheckingUpdate(false);
    }
  };

  const handleUpdateContainer = async () => {
    if (!detail || !updateInfo?.isOpenSource) return;
    const ok = await dialog.confirm({
      title: 'Update & Recreate Container',
      message: `Pull latest "${detail.image}" and recreate "${detail.name}" in place? Automatic rollback triggers if startup fails.`,
      confirmLabel: 'Pull & Recreate',
      cancelLabel: 'Cancel',
      tone: 'warning',
    });
    if (!ok) return;
    setUpdatingImage(true);
    setUpdateMsg(null);
    try {
      const res = await api.updateContainer(detail.id);
      setUpdateMsg(`Updated ${res.image} successfully.`);
      onActionDone();
      onUpdatedContainer?.(res.updatedContainerId);
    } catch (err) {
      setUpdateMsg((err as Error).message);
    } finally {
      setUpdatingImage(false);
    }
  };

  const handleAction = async (action: 'start' | 'stop' | 'restart') => {
    if (!detail) return;
    setBusyAction(action);
    try {
      const res = await api.containerAction(detail.id, action);
      setDetail(res.detail);
      onActionDone();
    } finally {
      setBusyAction(null);
    }
  };

  const handleExec = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!detail || !cmdInput.trim()) return;
    const cmd = cmdInput.trim();
    setRunningCmd(true);
    try {
      const res = await api.execContainer(detail.id, cmd);
      setCmdHistory((prev) => [...prev, { cmd, output: res.output, code: res.exitCode }]);
      setCmdInput('');
    } catch (err) {
      setCmdHistory((prev) => [
        ...prev,
        { cmd, output: (err as Error).message, code: 1 },
      ]);
    } finally {
      setRunningCmd(false);
    }
  };

  return (
    <AnimatePresence>
      {containerId && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          onClick={onClose}
          style={{
            position: 'fixed',
            inset: 0,
            zIndex: 50,
            background: 'rgba(12, 10, 22, 0.34)',
            backdropFilter: 'blur(6px)',
            display: 'flex',
            justifyContent: 'flex-end',
            padding: 14,
          }}
        >
          <motion.aside
            initial={{ x: 420, opacity: 0 }}
            animate={{ x: 0, opacity: 1 }}
            exit={{ x: 420, opacity: 0 }}
            transition={{ type: 'spring', stiffness: 310, damping: 32 }}
            onClick={(e) => e.stopPropagation()}
            className="liquid-glass-elevated"
            style={{
              width: 'min(540px, 100%)',
              height: '100%',
              borderRadius: 24,
              display: 'flex',
              flexDirection: 'column',
              overflow: 'hidden',
            }}
          >
            {/* Header */}
            <div
              style={{
                padding: '16px 18px',
                borderBottom: '1px solid var(--glass-border)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 10,
              }}
            >
              <div>
                <div style={{ fontSize: 16, fontWeight: 750 }}>
                  {detail?.name ?? 'Loading container...'}
                </div>
                {detail && (
                  <div className="mono" style={{ fontSize: 11.5, color: 'var(--ink-muted)' }}>
                    {detail.shortId} · {detail.image}
                  </div>
                )}
              </div>
              <button type="button" className="glass-btn" onClick={onClose}>
                <X size={15} />
              </button>
            </div>

            {/* Body */}
            <div style={{ flex: 1, overflowY: 'auto', padding: 18, display: 'flex', flexDirection: 'column', gap: 16 }}>
              {loading && !detail ? (
                <div style={{ color: 'var(--ink-muted)', fontSize: 13 }}>Inspecting container...</div>
              ) : detail ? (
                <>
                  {/* Lifecycle Actions */}
                  <div
                    className="liquid-glass-subtle"
                    style={{
                      borderRadius: 16,
                      padding: 12,
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 10,
                      flexWrap: 'wrap',
                    }}
                  >
                    <div>
                      <div style={{ fontSize: 11, color: 'var(--ink-muted)', fontWeight: 700 }}>
                        LIFECYCLE STATUS
                      </div>
                      <div style={{ fontSize: 13.5, fontWeight: 700, marginTop: 2 }}>
                        {detail.status} · Restarts: {detail.restartCount}
                      </div>
                    </div>
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                      <button
                        type="button"
                        className="glass-btn"
                        disabled={!enableActions || detail.state === 'running' || busyAction !== null}
                        onClick={() => handleAction('start')}
                      >
                        <Play size={13} />
                        Start
                      </button>
                      <button
                        type="button"
                        className="glass-btn"
                        disabled={!enableActions || detail.state !== 'running' || busyAction !== null}
                        onClick={() => handleAction('restart')}
                      >
                        <RotateCw size={13} />
                        Restart
                      </button>
                      <button
                        type="button"
                        className="glass-btn"
                        disabled={!enableActions || detail.state !== 'running' || busyAction !== null}
                        onClick={() => handleAction('stop')}
                      >
                        <Square size={13} />
                        Stop
                      </button>
                    </div>
                  </div>

                  {/* Open-Source Image Updater */}
                  <div className="liquid-glass-subtle" style={{ borderRadius: 16, padding: 12 }}>
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 10,
                        flexWrap: 'wrap',
                      }}
                    >
                      <div style={{ minWidth: 0 }}>
                        <div style={{ fontSize: 11, color: 'var(--ink-muted)', fontWeight: 700 }}>
                          OPEN-SOURCE IMAGE UPDATER
                        </div>
                        <div style={{ fontSize: 12.5, fontWeight: 700, marginTop: 3, display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                          {checkingUpdate ? (
                            'Checking registry digest...'
                          ) : updateInfo?.status === 'update_available' ? (
                            <span style={{ color: 'var(--status-warn)', display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                              <ArrowUpCircle size={14} /> Update available on {updateInfo.registry}
                            </span>
                          ) : updateInfo?.status === 'up_to_date' ? (
                            <span style={{ color: 'var(--status-ok)', display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                              <CheckCircle2 size={14} /> Up to date ({updateInfo.registry})
                            </span>
                          ) : updateInfo?.status === 'pinned_digest' ? (
                            'Digest-pinned image'
                          ) : updateInfo?.status === 'local_only' ? (
                            'Local/private build (no public registry)'
                          ) : (
                            'Checking registry...'
                          )}
                          {updateInfo?.sourceUrl && (
                            <a
                              href={updateInfo.sourceUrl}
                              target="_blank"
                              rel="noreferrer"
                              style={{ color: 'var(--accent-mint)', display: 'inline-flex', alignItems: 'center', gap: 3, fontSize: 11 }}
                            >
                              Source <ExternalLink size={11} />
                            </a>
                          )}
                        </div>
                        {updateInfo?.remoteDigest && (
                          <div className="mono" style={{ fontSize: 10.5, color: 'var(--ink-muted)', marginTop: 2 }}>
                            remote {updateInfo.remoteDigest.slice(0, 19)}…
                          </div>
                        )}
                      </div>

                      <div style={{ display: 'flex', gap: 6 }}>
                        <button
                          type="button"
                          className="glass-btn"
                          disabled={checkingUpdate || updatingImage}
                          onClick={() => void handleCheckUpdate()}
                          title="Re-check registry digest"
                        >
                          <RefreshCw size={12} /> Check
                        </button>
                        {updateInfo?.isOpenSource && (
                          <button
                            type="button"
                            className={`glass-btn ${updateInfo.status === 'update_available' ? 'active' : ''}`}
                            disabled={updatingImage || checkingUpdate}
                            onClick={() => void handleUpdateContainer()}
                          >
                            <ArrowUpCircle size={13} />
                            {updatingImage ? 'Updating...' : 'Update Image'}
                          </button>
                        )}
                      </div>
                    </div>
                    {updateMsg && (
                      <div className="mono" style={{ fontSize: 11, marginTop: 8, color: 'var(--ink-secondary)' }}>
                        {updateMsg}
                      </div>
                    )}
                  </div>

                  {/* Stats Grid */}
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 10 }}>
                    <div className="liquid-glass-subtle" style={{ borderRadius: 14, padding: 11 }}>
                      <div style={{ fontSize: 10.5, color: 'var(--ink-muted)', fontWeight: 700 }}>CPU</div>
                      <div style={{ fontSize: 18, fontWeight: 800, marginTop: 2 }}>
                        {detail.stats.cpuPercent.toFixed(1)}%
                      </div>
                    </div>
                    <div className="liquid-glass-subtle" style={{ borderRadius: 14, padding: 11 }}>
                      <div style={{ fontSize: 10.5, color: 'var(--ink-muted)', fontWeight: 700 }}>MEMORY</div>
                      <div style={{ fontSize: 18, fontWeight: 800, marginTop: 2 }}>
                        {formatBytes(detail.stats.memoryUsageBytes)}
                      </div>
                    </div>
                    <div className="liquid-glass-subtle" style={{ borderRadius: 14, padding: 11 }}>
                      <div style={{ fontSize: 10.5, color: 'var(--ink-muted)', fontWeight: 700 }}>NET I/O</div>
                      <div className="mono" style={{ fontSize: 12, fontWeight: 700, marginTop: 5 }}>
                        ↓ {formatBps(detail.stats.netRxRateBps)}
                        <br />↑ {formatBps(detail.stats.netTxRateBps)}
                      </div>
                    </div>
                  </div>

                  {/* Network Attachments */}
                  <div className="liquid-glass-subtle" style={{ borderRadius: 16, padding: 13 }}>
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 7,
                        fontSize: 12,
                        fontWeight: 750,
                        marginBottom: 8,
                      }}
                    >
                      <Network size={14} /> Docker Network Attachments ({detail.networkDetails.length})
                    </div>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 7 }}>
                      {detail.networkDetails.map((net) => (
                        <div
                          key={net.networkName}
                          className="mono"
                          style={{
                            fontSize: 11.5,
                            padding: '7px 10px',
                            borderRadius: 10,
                            background: 'var(--code-bg)',
                            display: 'flex',
                            justifyContent: 'space-between',
                            gap: 8,
                            flexWrap: 'wrap',
                          }}
                        >
                          <span style={{ fontWeight: 700 }}>{net.networkName}</span>
                          <span>{net.ipAddress || 'dynamic'}</span>
                          <span style={{ color: 'var(--ink-muted)' }}>gw {net.gateway || '—'}</span>
                        </div>
                      ))}
                    </div>
                  </div>

                  {/* Exec Shell */}
                  <div className="liquid-glass-subtle" style={{ borderRadius: 16, padding: 13 }}>
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 7,
                        marginBottom: 8,
                        flexWrap: 'wrap',
                      }}
                    >
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7, fontSize: 12, fontWeight: 750 }}>
                        <Terminal size={14} /> Container Shell Exec
                      </span>
                      {enableShell && detail.state === 'running' && (
                        <div style={{ display: 'flex', gap: 5 }}>
                          <button
                            type="button"
                            className="glass-btn active"
                            style={{ padding: '4px 9px', fontSize: 11 }}
                            onClick={() => onOpenTerminal(detail.id, 'shell')}
                          >
                            Interactive PTY
                          </button>
                          <button
                            type="button"
                            className="glass-btn"
                            style={{ padding: '4px 9px', fontSize: 11 }}
                            onClick={() => onOpenTerminal(detail.id, 'attach')}
                          >
                            Attach PID 1
                          </button>
                        </div>
                      )}
                    </div>
                    <div
                      className="mono"
                      style={{
                        background: 'var(--terminal-bg)',
                        borderRadius: 12,
                        padding: 10,
                        fontSize: 11.5,
                        minHeight: 90,
                        maxHeight: 190,
                        overflowY: 'auto',
                        marginBottom: 8,
                        border: '1px solid var(--glass-border)',
                      }}
                    >
                      {cmdHistory.length === 0 ? (
                        <span style={{ color: 'var(--ink-muted)' }}>
                          Run non-interactive commands (e.g. `ip addr`, `ps`, `env`, `uname -a`)
                        </span>
                      ) : (
                        cmdHistory.map((item, i) => (
                          <div key={i} style={{ marginBottom: 8 }}>
                            <div style={{ color: 'var(--accent-mint)', fontWeight: 700 }}>
                              $ {item.cmd}
                            </div>
                            <pre style={{ margin: '2px 0 0', whiteSpace: 'pre-wrap' }}>{item.output}</pre>
                          </div>
                        ))
                      )}
                    </div>
                    <form onSubmit={handleExec} style={{ display: 'flex', gap: 6 }}>
                      <input
                        className="glass-input mono"
                        value={cmdInput}
                        onChange={(e) => setCmdInput(e.target.value)}
                        placeholder="Enter shell command..."
                        style={{ fontSize: 12 }}
                      />
                      <button type="submit" className="glass-btn active" disabled={runningCmd}>
                        {runningCmd ? 'Running...' : 'Run'}
                      </button>
                    </form>
                  </div>

                  {/* Mounts & Env */}
                  {detail.mounts.length > 0 && (
                    <div className="liquid-glass-subtle" style={{ borderRadius: 16, padding: 13 }}>
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: 7,
                          fontSize: 12,
                          fontWeight: 750,
                          marginBottom: 8,
                        }}
                      >
                        <HardDrive size={14} /> Mounts ({detail.mounts.length})
                      </div>
                      <div className="mono" style={{ fontSize: 11.2, display: 'flex', flexDirection: 'column', gap: 5 }}>
                        {detail.mounts.map((m, idx) => (
                          <div key={idx} style={{ padding: '5px 8px', borderRadius: 8, background: 'var(--code-bg)' }}>
                            {m.source} → {m.destination} ({m.rw ? 'rw' : 'ro'})
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  <div className="liquid-glass-subtle" style={{ borderRadius: 16, padding: 13 }}>
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        marginBottom: 8,
                      }}
                    >
                      <span style={{ fontSize: 12, fontWeight: 750 }}>
                        Environment ({detail.env.length})
                      </span>
                      <button
                        type="button"
                        className="glass-btn"
                        style={{ padding: '4px 9px', fontSize: 11 }}
                        onClick={() => setShowEnvSecrets((v) => !v)}
                      >
                        {showEnvSecrets ? <EyeOff size={12} /> : <Eye size={12} />}
                        {showEnvSecrets ? 'Mask' : 'Reveal'}
                      </button>
                    </div>
                    <div className="mono" style={{ fontSize: 11.2, display: 'flex', flexDirection: 'column', gap: 4 }}>
                      {detail.env.map((e, i) => {
                        const [k, ...rest] = e.split('=');
                        const val = rest.join('=');
                        const sensitive = /secret|token|pass|key|pwd/i.test(k);
                        return (
                          <div key={i} style={{ padding: '4px 8px', borderRadius: 8, background: 'var(--code-bg)' }}>
                            <strong>{k}</strong>={sensitive && !showEnvSecrets ? '••••••••' : val}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                </>
              ) : (
                <div style={{ color: 'var(--ink-muted)' }}>Container not found.</div>
              )}
            </div>
          </motion.aside>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
