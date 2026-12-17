import { AnimatePresence, motion } from 'framer-motion';
import { Database, Download, Maximize2, Minimize2, Play, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { SqlQueryResponse } from '../../../shared/types';
import { api } from '../api/client';

interface SqlAnalyticsDrawerProps {
  open: boolean;
  containerIds?: string[];
  scopeLabel: string;
  onClose: () => void;
}

const PRESETS = [
  { label: 'Recent 100', sql: 'SELECT * FROM logs LIMIT 100' },
  {
    label: 'Count by Level',
    sql: 'SELECT level, COUNT(*) AS total FROM logs GROUP BY level ORDER BY total DESC',
  },
  {
    label: 'Count by Container',
    sql: 'SELECT container, COUNT(*) AS lines FROM logs GROUP BY container ORDER BY lines DESC',
  },
  {
    label: 'Errors Only',
    sql: "SELECT timestamp, container, message FROM logs WHERE level IN ('error', 'fatal') ORDER BY timestamp DESC LIMIT 100",
  },
];

export function SqlAnalyticsDrawer({
  open,
  containerIds,
  scopeLabel,
  onClose,
}: SqlAnalyticsDrawerProps) {
  const [query, setQuery] = useState(PRESETS[0].sql);
  const [result, setResult] = useState<SqlQueryResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const [maximized, setMaximized] = useState(false);

  const runQuery = async (sqlToRun = query) => {
    setRunning(true);
    setError(null);
    try {
      const res = await api.runSqlLogs(sqlToRun, containerIds, 180);
      setResult(res);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setRunning(false);
    }
  };

  useEffect(() => {
    if (open) {
      void runQuery(query);
    }
  }, [open, containerIds?.join(',')]);

  const exportCsv = () => {
    if (!result || result.rows.length === 0) return;
    const escape = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const lines = [
      result.columns.map(escape).join(','),
      ...result.rows.map((r) => result.columns.map((c) => escape(r[c])).join(',')),
    ];
    const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `wrenchler-sql-${Date.now()}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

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
            zIndex: 65,
            background: 'rgba(10, 8, 22, 0.42)',
            backdropFilter: 'blur(7px)',
            display: 'flex',
            justifyContent: 'flex-end',
            padding: 14,
          }}
        >
          <motion.div
            initial={{ x: 460, opacity: 0 }}
            animate={{ x: 0, opacity: 1 }}
            exit={{ x: 460, opacity: 0 }}
            transition={{ type: 'spring', stiffness: 310, damping: 32 }}
            onClick={(e) => e.stopPropagation()}
            className="liquid-glass-elevated"
            style={{
              width: maximized ? '100%' : 'min(820px, 100%)',
              height: '100%',
              borderRadius: 24,
              display: 'flex',
              flexDirection: 'column',
              overflow: 'hidden',
            }}
          >
            <div
              style={{
                padding: '14px 18px',
                borderBottom: '1px solid var(--glass-border)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 10,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 9 }}>
                <Database size={17} />
                <div>
                  <div style={{ fontSize: 15.5, fontWeight: 800 }}>SQL Log Analytics</div>
                  <div className="mono" style={{ fontSize: 11, color: 'var(--ink-muted)' }}>
                    Scope: {scopeLabel}
                  </div>
                </div>
              </div>
              <div style={{ display: 'flex', gap: 6 }}>
                <button
                  type="button"
                  className="glass-btn"
                  onClick={() => setMaximized((v) => !v)}
                  title={maximized ? 'Restore width' : 'Maximize'}
                >
                  {maximized ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
                </button>
                <button type="button" className="glass-btn" onClick={onClose}>
                  <X size={15} />
                </button>
              </div>
            </div>

            <div style={{ padding: 16, borderBottom: '1px solid var(--glass-border)', display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                {PRESETS.map((p) => (
                  <button
                    key={p.label}
                    type="button"
                    className="glass-btn"
                    style={{ padding: '4px 10px', fontSize: 11.2, borderRadius: 999 }}
                    onClick={() => {
                      setQuery(p.sql);
                      void runQuery(p.sql);
                    }}
                  >
                    {p.label}
                  </button>
                ))}
              </div>

              <textarea
                className="glass-input mono"
                rows={3}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                    e.preventDefault();
                    void runQuery();
                  }
                }}
                style={{ fontSize: 12.2, resize: 'vertical' }}
              />

              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
                <span className="mono" style={{ fontSize: 11, color: 'var(--ink-muted)' }}>
                  Columns: `timestamp`, `container`, `level`, `stream`, `message`, `json.&lt;field&gt;` · Ctrl+Enter to run
                </span>
                <div style={{ display: 'flex', gap: 6 }}>
                  {result && result.rowCount > 0 && (
                    <button type="button" className="glass-btn" onClick={exportCsv}>
                      <Download size={13} /> CSV
                    </button>
                  )}
                  <button type="button" className="glass-btn active" disabled={running} onClick={() => void runQuery()}>
                    <Play size={13} /> {running ? 'Running...' : 'Run Query'}
                  </button>
                </div>
              </div>
            </div>

            {error && (
              <div className="mono" style={{ padding: '10px 16px', fontSize: 12, color: 'var(--status-err)', background: 'rgba(236, 190, 234, 0.25)' }}>
                {error}
              </div>
            )}

            <div style={{ flex: 1, overflow: 'auto', padding: 14 }}>
              {result && (
                <>
                  <div className="mono" style={{ fontSize: 11, color: 'var(--ink-muted)', marginBottom: 8 }}>
                    {result.rowCount} rows returned · scanned {result.scannedLogs} log lines in {result.elapsedMs}ms
                  </div>
                  <table className="mono" style={{ width: '100%', borderCollapse: 'collapse', fontSize: 11.5 }}>
                    <thead>
                      <tr style={{ borderBottom: '1px solid var(--glass-border)', textAlign: 'left', color: 'var(--ink-muted)' }}>
                        {result.columns.map((col) => (
                          <th key={col} style={{ padding: '7px 9px', whiteSpace: 'nowrap' }}>
                            {col}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {result.rows.map((row, idx) => (
                        <tr key={idx} style={{ borderBottom: '1px solid rgba(140, 120, 175, 0.08)' }}>
                          {result.columns.map((col) => (
                            <td key={col} style={{ padding: '6px 9px', verticalAlign: 'top', maxWidth: 420, wordBreak: 'break-word' }}>
                              {String(row[col] ?? '')}
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </>
              )}
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
