import { AnimatePresence, motion } from 'framer-motion';
import {
  ArrowDownToLine,
  Braces,
  Check,
  ChevronDown,
  Clock,
  Copy,
  Database,
  Download,
  Filter,
  Link2,
  Pause,
  Play,
  Regex,
  Search,
  SlidersHorizontal,
  Terminal,
  Trash2,
  WrapText,
  X,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { ContainerSummary, LogEntry, LogLevel } from '../../../shared/types';
import { api, formatBytes, openLogStream } from '../api/client';
import { filterLogEntries, foldRepeatedLogs, formatLogTime } from '../utils/logFormat';
import type { WrenchlerUiPrefs } from '../utils/prefs';

interface LogViewerProps {
  containers: ContainerSummary[];
  selectedIds: string[];
  mergedGroup: { ids: string[]; label: string } | null;
  uiPrefs: WrenchlerUiPrefs;
  enableShell: boolean;
  onRemovePane: (id: string) => void;
  onClearMergedGroup: () => void;
  onReplacePane: (oldId: string, newId: string) => void;
  onInspect: (id: string) => void;
  onOpenTerminal: (id: string, mode: 'shell' | 'attach') => void;
  onOpenSql: (ids: string[], label: string) => void;
}

type TimeRangeKey = 'live' | '15m' | '1h' | '6h' | '24h' | 'custom';

const LEVELS: Array<LogLevel | 'all'> = ['all', 'info', 'warn', 'error', 'fatal', 'debug', 'trace'];

const LEVEL_STYLES: Record<LogLevel, { bg: string; color: string; border: string }> = {
  info: { bg: 'rgba(157, 231, 226, 0.28)', color: 'var(--status-info)', border: '#9de7e2' },
  warn: { bg: 'rgba(249, 243, 120, 0.34)', color: 'var(--status-warn)', border: '#f9f378' },
  error: { bg: 'rgba(236, 190, 234, 0.42)', color: 'var(--status-err)', border: '#ecbeea' },
  fatal: { bg: 'rgba(236, 120, 160, 0.42)', color: 'var(--status-err)', border: '#ff80ab' },
  debug: { bg: 'rgba(215, 169, 236, 0.28)', color: 'var(--accent-primary)', border: '#d7a9ec' },
  trace: { bg: 'rgba(195, 238, 121, 0.28)', color: 'var(--accent-lime)', border: '#c3ee79' },
  unknown: { bg: 'rgba(150, 150, 170, 0.2)', color: 'var(--ink-secondary)', border: 'transparent' },
};

interface SinglePaneProps {
  container: ContainerSummary;
  allContainers: ContainerSummary[];
  uiPrefs: WrenchlerUiPrefs;
  enableShell: boolean;
  canClose: boolean;
  onClose: () => void;
  onSwitchContainer: (newId: string) => void;
  onInspect: () => void;
  onOpenTerminal: (mode: 'shell' | 'attach') => void;
  onOpenSql: () => void;
  mergedIds?: string[];
  mergedTitle?: string;
}

function LogPane({
  container,
  allContainers,
  uiPrefs,
  enableShell,
  canClose,
  onClose,
  onSwitchContainer,
  onInspect,
  onOpenTerminal,
  onOpenSql,
  mergedIds,
  mergedTitle,
}: SinglePaneProps) {
  const [entries, setEntries] = useState<LogEntry[]>([]);
  const [status, setStatus] = useState<'connecting' | 'open' | 'closed' | 'error'>('connecting');
  const [query, setQuery] = useState('');
  const [useRegex, setUseRegex] = useState(false);
  const [level, setLevel] = useState<LogLevel | 'all'>('all');
  const [streamFilter, setStreamFilter] = useState<'all' | 'stdout' | 'stderr'>('all');
  const [timeRange, setTimeRange] = useState<TimeRangeKey>('live');
  const [customMinutes, setCustomMinutes] = useState(180);
  const [showFilterPopover, setShowFilterPopover] = useState(false);
  const [showSwitcher, setShowSwitcher] = useState(false);
  const [showTimestamps, setShowTimestamps] = useState(uiPrefs.showTimestamps);
  const [wrapLines, setWrapLines] = useState(uiPrefs.softWrap);
  const [prettyJson, setPrettyJson] = useState(uiPrefs.lineStyle === 'readable');
  const [paused, setPaused] = useState(false);
  const [autoScroll, setAutoScroll] = useState(true);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const listRef = useRef<HTMLDivElement>(null);
  const pausedRef = useRef(paused);
  pausedRef.current = paused;

  useEffect(() => {
    setShowTimestamps(uiPrefs.showTimestamps);
    setWrapLines(uiPrefs.softWrap);
    setPrettyJson(uiPrefs.lineStyle === 'readable');
  }, [uiPrefs.showTimestamps, uiPrefs.softWrap, uiPrefs.lineStyle]);

  const streamKey = (mergedIds ?? [container.id]).join(',');

  // Live WebSocket stream OR historical time-range query
  useEffect(() => {
    const ids = streamKey.split(',').filter(Boolean);
    if (ids.length === 0) return;

    if (timeRange === 'live') {
      setEntries([]);
      const close = openLogStream(
        ids,
        160,
        (entry) => {
          if (pausedRef.current) return;
          setEntries((prev) => {
            const next = [...prev, entry];
            return next.length > 800 ? next.slice(next.length - 800) : next;
          });
        },
        setStatus
      );
      return close;
    }

    let alive = true;
    const nowSec = Math.floor(Date.now() / 1000);
    const lookbackMin =
      timeRange === '15m'
        ? 15
        : timeRange === '1h'
          ? 60
          : timeRange === '6h'
            ? 360
            : timeRange === '24h'
              ? 1440
              : Math.max(5, customMinutes);
    const since = nowSec - lookbackMin * 60;

    setStatus('connecting');
    Promise.all(
      ids.map((id) => api.getLogsRange(id, { since, until: nowSec, tail: 1500 }).catch(() => ({ entries: [] })))
    ).then((batches) => {
      if (!alive) return;
      const merged = batches.flatMap((b) => b.entries);
      merged.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
      setEntries(merged);
      setStatus('closed');
    });

    return () => {
      alive = false;
    };
  }, [streamKey, timeRange, customMinutes]);

  const filtered = useMemo(
    () => filterLogEntries(entries, { query, useRegex, level, stream: streamFilter }),
    [entries, query, useRegex, level, streamFilter]
  );

  const displayRows = useMemo(
    () => foldRepeatedLogs(filtered, uiPrefs.foldRepeated),
    [filtered, uiPrefs.foldRepeated]
  );

  useEffect(() => {
    if (!autoScroll || !listRef.current) return;
    listRef.current.scrollTop = listRef.current.scrollHeight;
  }, [displayRows.length, autoScroll]);

  const copyText = (text: string, key: string) => {
    void navigator.clipboard.writeText(text);
    setCopiedKey(key);
    setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1400);
  };

  const downloadLogs = () => {
    const text = filtered
      .map((e) => `${e.timestamp} [${e.containerName}] [${e.level.toUpperCase()}] ${e.raw}`)
      .join('\n');
    const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${mergedIds ? 'wrenchler-merged' : container.name}.log`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const matchingSiblings = useMemo(() => {
    if (mergedIds) return [];
    const base = container.service || container.name.replace(/-\d+$/, '');
    return allContainers.filter(
      (c) => c.id === container.id || c.name === container.name || (c.service && c.service === base)
    );
  }, [allContainers, container, mergedIds]);

  const fontPx = uiPrefs.fontSize === 'small' ? 11.2 : uiPrefs.fontSize === 'large' ? 13.4 : 12.2;

  return (
    <motion.div
      layout
      initial={{ opacity: 0, scale: 0.985, y: 8 }}
      animate={{ opacity: 1, scale: 1, y: 0 }}
      exit={{ opacity: 0, scale: 0.97 }}
      transition={{ duration: 0.24, ease: [0.22, 1, 0.36, 1] }}
      className="liquid-glass"
      style={{
        borderRadius: 22,
        display: 'flex',
        flexDirection: 'column',
        minWidth: 0,
        minHeight: 0,
        height: '100%',
        overflow: 'hidden',
        position: 'relative',
      }}
    >
      {/* Pane Header */}
      <div
        style={{
          padding: '11px 14px',
          borderBottom: '1px solid var(--glass-border)',
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 10,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0, position: 'relative' }}>
          <span
            className={container.state === 'running' ? 'status-pulse' : undefined}
            style={{
              width: 9,
              height: 9,
              borderRadius: '50%',
              background: container.state === 'running' ? 'var(--status-ok)' : 'var(--ink-muted)',
              flexShrink: 0,
            }}
          />
          <div style={{ minWidth: 0 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              {mergedIds ? (
                <span style={{ fontWeight: 750, fontSize: 14.5 }}>
                  {mergedTitle ?? `Merged Stream (${mergedIds.length} containers)`}
                </span>
              ) : (
                <button
                  type="button"
                  onClick={() => setShowSwitcher((v) => !v)}
                  style={{
                    border: 'none',
                    background: 'transparent',
                    color: 'var(--ink-primary)',
                    fontWeight: 750,
                    fontSize: 14.5,
                    cursor: 'pointer',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 5,
                    padding: 0,
                  }}
                >
                  {container.name}
                  {matchingSiblings.length > 1 && (
                    <span className="mono" style={{ fontSize: 10.5, padding: '1px 6px', borderRadius: 999, background: 'var(--code-bg)' }}>
                      {matchingSiblings.length}
                    </span>
                  )}
                  <ChevronDown size={13} />
                </button>
              )}

              <span
                className="mono"
                style={{
                  fontSize: 10.5,
                  padding: '2px 7px',
                  borderRadius: 999,
                  background:
                    timeRange !== 'live'
                      ? 'rgba(249, 243, 120, 0.36)'
                      : status === 'open'
                        ? 'rgba(195, 238, 121, 0.34)'
                        : 'rgba(236, 190, 234, 0.35)',
                  border: '1px solid var(--glass-border)',
                }}
              >
                {timeRange !== 'live'
                  ? `RANGE ${timeRange.toUpperCase()}`
                  : paused
                    ? 'PAUSED'
                    : status === 'open'
                      ? 'LIVE'
                      : status.toUpperCase()}
              </span>
            </div>
            {!mergedIds && (
              <div className="mono" style={{ fontSize: 11, color: 'var(--ink-muted)', display: 'flex', gap: 10 }}>
                <span>{container.image}</span>
                <span>CPU {container.stats.cpuPercent.toFixed(1)}%</span>
                <span>MEM {formatBytes(container.stats.memoryUsageBytes)}</span>
              </div>
            )}
          </div>

          {/* Container Switcher Dropdown */}
          {showSwitcher && !mergedIds && (
            <div
              className="liquid-glass-elevated"
              style={{
                position: 'absolute',
                top: 40,
                left: 0,
                zIndex: 30,
                width: 280,
                borderRadius: 14,
                padding: 6,
                display: 'flex',
                flexDirection: 'column',
                gap: 3,
              }}
            >
              {(matchingSiblings.length > 0 ? matchingSiblings : allContainers.slice(0, 12)).map((c) => (
                <button
                  key={c.id}
                  type="button"
                  className={`glass-btn ${c.id === container.id ? 'active' : ''}`}
                  style={{ justifyContent: 'space-between', padding: '6px 9px', fontSize: 11.5 }}
                  onClick={() => {
                    setShowSwitcher(false);
                    onSwitchContainer(c.id);
                  }}
                >
                  <span>{c.name}</span>
                  <span className="mono" style={{ fontSize: 10, color: 'var(--ink-muted)' }}>{c.state}</span>
                </button>
              ))}
            </div>
          )}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap', position: 'relative' }}>
          <button
            type="button"
            className={`glass-btn ${timeRange !== 'live' || streamFilter !== 'all' ? 'active' : ''}`}
            onClick={() => setShowFilterPopover((v) => !v)}
            title="Time range & stream filters"
            style={{ fontSize: 11.5, padding: '6px 10px' }}
          >
            <Filter size={12} />
            {timeRange === 'live' ? 'Live' : timeRange} · {streamFilter}
          </button>

          {showFilterPopover && (
            <div
              className="liquid-glass-elevated"
              style={{
                position: 'absolute',
                top: 38,
                right: 0,
                zIndex: 30,
                width: 270,
                borderRadius: 16,
                padding: 12,
                display: 'flex',
                flexDirection: 'column',
                gap: 9,
              }}
            >
              <div style={{ fontSize: 10.5, fontWeight: 800, color: 'var(--ink-muted)' }}>TIME RANGE</div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 5 }}>
                {(
                  [
                    ['live', 'Live'],
                    ['15m', 'Last 15 min'],
                    ['1h', 'Last hour'],
                    ['6h', 'Last 6 hours'],
                    ['24h', 'Last 24 hours'],
                    ['custom', 'Custom min'],
                  ] as Array<[TimeRangeKey, string]>
                ).map(([k, lbl]) => (
                  <button
                    key={k}
                    type="button"
                    className={`glass-btn ${timeRange === k ? 'active' : ''}`}
                    style={{ fontSize: 11, padding: '5px 8px' }}
                    onClick={() => {
                      setTimeRange(k);
                      if (k !== 'custom') setShowFilterPopover(false);
                    }}
                  >
                    {lbl}
                  </button>
                ))}
              </div>
              {timeRange === 'custom' && (
                <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                  <input
                    type="number"
                    min={5}
                    max={10080}
                    className="glass-input mono"
                    value={customMinutes}
                    onChange={(e) => setCustomMinutes(Number(e.target.value) || 60)}
                    style={{ padding: '4px 8px', fontSize: 11.5 }}
                  />
                  <span className="mono" style={{ fontSize: 11 }}>min ago</span>
                </div>
              )}

              <div style={{ fontSize: 10.5, fontWeight: 800, color: 'var(--ink-muted)', marginTop: 4 }}>STREAM</div>
              <div style={{ display: 'flex', gap: 5 }}>
                {(['all', 'stdout', 'stderr'] as const).map((s) => (
                  <button
                    key={s}
                    type="button"
                    className={`glass-btn ${streamFilter === s ? 'active' : ''}`}
                    style={{ flex: 1, fontSize: 11, padding: '4px 6px', textTransform: 'uppercase' }}
                    onClick={() => setStreamFilter(s)}
                  >
                    {s}
                  </button>
                ))}
              </div>
            </div>
          )}

          {timeRange === 'live' && (
            <button
              type="button"
              className={`glass-btn ${paused ? 'active' : ''}`}
              onClick={() => setPaused((v) => !v)}
              title={paused ? 'Resume stream' : 'Pause stream'}
            >
              {paused ? <Play size={13} /> : <Pause size={13} />}
              {paused ? 'Resume' : 'Pause'}
            </button>
          )}
          <button type="button" className={`glass-btn ${autoScroll ? 'active' : ''}`} onClick={() => setAutoScroll((v) => !v)} title="Auto-scroll">
            <ArrowDownToLine size={13} />
          </button>
          <button type="button" className={`glass-btn ${showTimestamps ? 'active' : ''}`} onClick={() => setShowTimestamps((v) => !v)} title="Toggle timestamps">
            <Clock size={13} />
          </button>
          <button type="button" className={`glass-btn ${wrapLines ? 'active' : ''}`} onClick={() => setWrapLines((v) => !v)} title="Toggle line wrap">
            <WrapText size={13} />
          </button>
          <button type="button" className={`glass-btn ${prettyJson ? 'active' : ''}`} onClick={() => setPrettyJson((v) => !v)} title="Format JSON logs">
            <Braces size={13} />
          </button>
          <button type="button" className="glass-btn" onClick={onOpenSql} title="SQL Analytics (S)">
            <Database size={13} /> SQL
          </button>
          <button
            type="button"
            className="glass-btn"
            onClick={() => copyText(filtered.map((e) => e.raw).join('\n'), 'all')}
            title="Copy all filtered logs"
          >
            {copiedKey === 'all' ? <Check size={13} /> : <Copy size={13} />}
          </button>
          <button
            type="button"
            className="glass-btn"
            onClick={() => {
              const url = new URL(window.location.href);
              url.searchParams.set('c', container.id);
              if (query) url.searchParams.set('q', query);
              copyText(url.toString(), 'link');
            }}
            title="Copy permanent link"
          >
            {copiedKey === 'link' ? <Check size={13} /> : <Link2 size={13} />}
          </button>
          <button type="button" className="glass-btn" onClick={downloadLogs} title="Download .log">
            <Download size={13} />
          </button>
          <button type="button" className="glass-btn" onClick={() => setEntries([])} title="Clear view">
            <Trash2 size={13} />
          </button>
          {!mergedIds && enableShell && (
            <button type="button" className="glass-btn" onClick={() => onOpenTerminal('shell')} title="Interactive PTY Shell">
              <Terminal size={13} />
            </button>
          )}
          {!mergedIds && (
            <button type="button" className="glass-btn" onClick={onInspect} title="Inspect & Actions">
              <SlidersHorizontal size={13} />
            </button>
          )}
          {canClose && (
            <button type="button" className="glass-btn" onClick={onClose} title="Close pane">
              <X size={13} />
            </button>
          )}
        </div>
      </div>

      {/* Filter Bar */}
      <div
        style={{
          padding: '8px 14px',
          borderBottom: '1px solid var(--glass-border)',
          display: 'flex',
          alignItems: 'center',
          gap: 10,
          flexWrap: 'wrap',
        }}
      >
        <div style={{ position: 'relative', flex: '1 1 220px' }}>
          <Search
            size={13}
            style={{ position: 'absolute', left: 10, top: '50%', transform: 'translateY(-50%)', color: 'var(--ink-muted)', pointerEvents: 'none' }}
          />
          <input
            className="glass-input mono"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={useRegex ? 'Regex filter (e.g. status=5\\d\\d|timeout)...' : 'Search logs...'}
            style={{ paddingLeft: 30, paddingRight: 36, paddingTop: 5, paddingBottom: 5, fontSize: 12 }}
          />
          <button
            type="button"
            title="Toggle Regex"
            onClick={() => setUseRegex((v) => !v)}
            style={{
              position: 'absolute',
              right: 5,
              top: '50%',
              transform: 'translateY(-50%)',
              borderRadius: 8,
              border: '1px solid var(--glass-border)',
              background: useRegex ? 'var(--pill-active-bg)' : 'transparent',
              color: 'var(--ink-primary)',
              padding: '3px 6px',
              cursor: 'pointer',
              display: 'grid',
              placeItems: 'center',
            }}
          >
            <Regex size={13} />
          </button>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap' }}>
          {LEVELS.map((lv) => (
            <button
              key={lv}
              type="button"
              onClick={() => setLevel(lv)}
              className={`glass-btn ${level === lv ? 'active' : ''}`}
              style={{ padding: '4px 9px', fontSize: 10.5, textTransform: 'uppercase', borderRadius: 999 }}
            >
              {lv}
            </button>
          ))}
          <span className="mono" style={{ fontSize: 11, color: 'var(--ink-muted)', marginLeft: 4 }}>
            {displayRows.length} rows
          </span>
        </div>
      </div>

      {/* Log Stream Body */}
      <div
        ref={listRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
          if (!nearBottom && autoScroll) setAutoScroll(false);
        }}
        className="mono"
        style={{
          flex: 1,
          overflowY: 'auto',
          overflowX: wrapLines ? 'hidden' : 'auto',
          background: 'var(--terminal-bg)',
          padding: '8px 10px',
          fontSize: fontPx,
          lineHeight: uiPrefs.compactMode ? 1.32 : 1.56,
        }}
      >
        {displayRows.length === 0 ? (
          <div style={{ padding: 28, textAlign: 'center', color: 'var(--ink-muted)' }}>
            Waiting for matching log entries...
          </div>
        ) : (
          displayRows.map(({ entry, repeatCount }) => {
            const badge = LEVEL_STYLES[entry.level] ?? LEVEL_STYLES.unknown;
            const isErrRow = uiPrefs.highlightErrorRows && (entry.level === 'error' || entry.level === 'fatal');
            return (
              <div
                key={entry.id}
                style={{
                  display: 'flex',
                  alignItems: 'flex-start',
                  gap: 8,
                  padding: uiPrefs.compactMode ? '1.5px 6px' : '3px 6px',
                  borderRadius: 7,
                  whiteSpace: wrapLines ? 'pre-wrap' : 'pre',
                  wordBreak: wrapLines ? 'break-word' : 'normal',
                  borderLeft: `3px solid ${badge.border}`,
                  background: isErrRow ? 'rgba(236, 120, 160, 0.14)' : 'transparent',
                  borderBottom: '1px solid rgba(140, 120, 175, 0.06)',
                }}
              >
                {showTimestamps && (
                  <span style={{ color: 'var(--ink-muted)', flexShrink: 0, fontSize: fontPx - 1 }}>
                    {formatLogTime(entry.timestamp)}
                  </span>
                )}
                {uiPrefs.showStreamLabels && (
                  <span style={{ color: 'var(--ink-muted)', flexShrink: 0, fontSize: 10 }}>
                    {entry.stream}
                  </span>
                )}
                {mergedIds && (
                  <span
                    style={{
                      flexShrink: 0,
                      fontSize: 10.5,
                      padding: '1px 6px',
                      borderRadius: 6,
                      background: 'rgba(215, 169, 236, 0.24)',
                      color: 'var(--ink-primary)',
                    }}
                  >
                    {entry.containerName}
                  </span>
                )}
                <span
                  style={{
                    flexShrink: 0,
                    fontSize: 10,
                    fontWeight: 700,
                    padding: '1px 6px',
                    borderRadius: 6,
                    background: badge.bg,
                    color: badge.color,
                    textTransform: 'uppercase',
                    minWidth: 46,
                    textAlign: 'center',
                  }}
                >
                  {entry.level}
                </span>
                <span style={{ flex: 1, minWidth: 0 }}>
                  {prettyJson && entry.json ? (
                    <span>
                      <span style={{ fontWeight: 600 }}>{entry.message}</span>{' '}
                      <span style={{ color: 'var(--ink-secondary)', fontSize: fontPx - 0.8 }}>
                        {Object.entries(entry.json)
                          .filter(([k]) => k !== 'msg' && k !== 'message' && k !== 'level')
                          .map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`)
                          .join(' ')}
                      </span>
                    </span>
                  ) : (
                    entry.raw
                  )}
                </span>
                {repeatCount > 1 && (
                  <span
                    style={{
                      flexShrink: 0,
                      fontSize: 10,
                      fontWeight: 750,
                      padding: '1px 6px',
                      borderRadius: 999,
                      background: 'var(--pill-active-bg)',
                      border: '1px solid var(--glass-border)',
                    }}
                  >
                    ×{repeatCount}
                  </span>
                )}
                <button
                  type="button"
                  title="Copy line"
                  onClick={() => copyText(entry.raw, entry.id)}
                  style={{
                    border: 'none',
                    background: 'transparent',
                    color: 'var(--ink-muted)',
                    cursor: 'pointer',
                    padding: '2px 4px',
                    flexShrink: 0,
                  }}
                >
                  {copiedKey === entry.id ? <Check size={11} /> : <Copy size={11} />}
                </button>
              </div>
            );
          })
        )}
      </div>
    </motion.div>
  );
}

export function LogViewer({
  containers,
  selectedIds,
  mergedGroup,
  uiPrefs,
  enableShell,
  onRemovePane,
  onClearMergedGroup,
  onReplacePane,
  onInspect,
  onOpenTerminal,
  onOpenSql,
}: LogViewerProps) {
  const [mergeMode, setMergeMode] = useState(false);

  const selectedContainers = useMemo(
    () =>
      selectedIds
        .map((id) => containers.find((c) => c.id === id))
        .filter((c): c is ContainerSummary => Boolean(c)),
    [containers, selectedIds]
  );

  if (mergedGroup && mergedGroup.ids.length > 0) {
    const anchor = containers.find((c) => mergedGroup.ids.includes(c.id)) ?? containers[0];
    if (!anchor) return null;
    return (
      <LogPane
        container={anchor}
        allContainers={containers}
        uiPrefs={uiPrefs}
        enableShell={enableShell}
        mergedIds={mergedGroup.ids}
        mergedTitle={mergedGroup.label}
        canClose={true}
        onClose={onClearMergedGroup}
        onSwitchContainer={() => {}}
        onInspect={() => onInspect(anchor.id)}
        onOpenTerminal={(mode) => onOpenTerminal(anchor.id, mode)}
        onOpenSql={() => onOpenSql(mergedGroup.ids, mergedGroup.label)}
      />
    );
  }

  if (selectedContainers.length === 0) {
    return null;
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10, height: '100%', minHeight: 0 }}>
      {selectedContainers.length > 1 && (
        <div
          className="liquid-glass-subtle"
          style={{
            borderRadius: 14,
            padding: '7px 12px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
          }}
        >
          <span style={{ fontSize: 12, color: 'var(--ink-secondary)', fontWeight: 600 }}>
            Multi-container workspace ({selectedContainers.length} selected)
          </span>
          <div style={{ display: 'flex', gap: 6 }}>
            <button
              type="button"
              className={`glass-btn ${!mergeMode ? 'active' : ''}`}
              onClick={() => setMergeMode(false)}
              style={{ padding: '4px 10px', fontSize: 11.5 }}
            >
              Split Screen
            </button>
            <button
              type="button"
              className={`glass-btn ${mergeMode ? 'active' : ''}`}
              onClick={() => setMergeMode(true)}
              style={{ padding: '4px 10px', fontSize: 11.5 }}
            >
              Merge All
            </button>
          </div>
        </div>
      )}

      {mergeMode && selectedContainers.length > 1 ? (
        <div style={{ flex: 1, minHeight: 0 }}>
          <LogPane
            container={selectedContainers[0]}
            allContainers={containers}
            uiPrefs={uiPrefs}
            enableShell={enableShell}
            mergedIds={selectedContainers.map((c) => c.id)}
            canClose={true}
            onClose={() => {
              selectedContainers.forEach((c) => onRemovePane(c.id));
            }}
            onSwitchContainer={(newId) => onReplacePane(selectedContainers[0].id, newId)}
            onInspect={() => onInspect(selectedContainers[0].id)}
            onOpenTerminal={(mode) => onOpenTerminal(selectedContainers[0].id, mode)}
            onOpenSql={() =>
              onOpenSql(
                selectedContainers.map((c) => c.id),
                `${selectedContainers.length} merged containers`
              )
            }
          />
        </div>
      ) : (
        <div
          style={{
            flex: 1,
            minHeight: 0,
            display: 'grid',
            gap: 12,
            gridTemplateColumns:
              selectedContainers.length === 1
                ? '1fr'
                : 'repeat(auto-fit, minmax(360px, 1fr))',
          }}
        >
          <AnimatePresence>
            {selectedContainers.map((container) => (
              <LogPane
                key={container.id}
                container={container}
                allContainers={containers}
                uiPrefs={uiPrefs}
                enableShell={enableShell}
                canClose={true}
                onClose={() => onRemovePane(container.id)}
                onSwitchContainer={(newId) => onReplacePane(container.id, newId)}
                onInspect={() => onInspect(container.id)}
                onOpenTerminal={(mode) => onOpenTerminal(container.id, mode)}
                onOpenSql={() => onOpenSql([container.id], container.name)}
              />
            ))}
          </AnimatePresence>
        </div>
      )}
    </div>
  );
}
