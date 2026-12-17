import type { LogEntry, LogLevel } from '../../../shared/types';

export interface LogFilterOptions {
  query: string;
  useRegex: boolean;
  level: LogLevel | 'all';
  stream?: 'all' | 'stdout' | 'stderr';
}

export interface FoldedLogEntry {
  entry: LogEntry;
  repeatCount: number;
}

export function filterLogEntries(entries: LogEntry[], opts: LogFilterOptions): LogEntry[] {
  const q = opts.query.trim();
  let regex: RegExp | null = null;
  if (q && opts.useRegex) {
    try {
      regex = new RegExp(q, 'i');
    } catch {
      regex = null;
    }
  }
  const lowerQ = q.toLowerCase();

  return entries.filter((entry) => {
    if (opts.stream && opts.stream !== 'all' && entry.stream !== opts.stream) {
      return false;
    }
    if (opts.level !== 'all' && entry.level !== opts.level) {
      return false;
    }
    if (!q) return true;
    if (regex) {
      return regex.test(entry.raw) || regex.test(entry.message);
    }
    return (
      entry.raw.toLowerCase().includes(lowerQ) ||
      entry.message.toLowerCase().includes(lowerQ) ||
      entry.containerName.toLowerCase().includes(lowerQ)
    );
  });
}

export function foldRepeatedLogs(entries: LogEntry[], enabled: boolean): FoldedLogEntry[] {
  if (!enabled) {
    return entries.map((entry) => ({ entry, repeatCount: 1 }));
  }
  const result: FoldedLogEntry[] = [];
  for (const entry of entries) {
    const prev = result[result.length - 1];
    if (
      prev &&
      prev.entry.containerId === entry.containerId &&
      prev.entry.raw === entry.raw &&
      prev.entry.level === entry.level
    ) {
      prev.repeatCount += 1;
    } else {
      result.push({ entry, repeatCount: 1 });
    }
  }
  return result;
}

export function formatLogTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(11, 23);
  return d.toLocaleTimeString([], {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}
