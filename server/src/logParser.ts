import type { LogEntry, LogLevel } from '../../shared/types.js';

let seq = 0;

const ANSI_REGEX = /\u001b\[[0-9;]*[A-Za-z]/g;
const TIMESTAMP_PREFIX_REGEX = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?)\s+(.*)$/;

export function stripAnsi(input: string): string {
  return input.replace(ANSI_REGEX, '');
}

export function detectLogLevel(line: string, stream: 'stdout' | 'stderr', parsedJson?: Record<string, unknown>): LogLevel {
  if (parsedJson) {
    const rawLevel = parsedJson.level ?? parsedJson.severity ?? parsedJson.lvl;
    if (typeof rawLevel === 'string') {
      const normalized = rawLevel.toLowerCase();
      if (normalized === 'fatal' || normalized === 'panic' || normalized === 'crit') return 'fatal';
      if (normalized.includes('err')) return 'error';
      if (normalized.includes('warn')) return 'warn';
      if (normalized.includes('debug')) return 'debug';
      if (normalized.includes('trace')) return 'trace';
      if (normalized.includes('info')) return 'info';
    }
    if (typeof rawLevel === 'number') {
      if (rawLevel >= 60) return 'fatal';
      if (rawLevel >= 50) return 'error';
      if (rawLevel >= 40) return 'warn';
      if (rawLevel >= 30) return 'info';
      if (rawLevel >= 20) return 'debug';
      return 'trace';
    }
  }

  const lower = line.toLowerCase();
  if (/\b(fatal|panic|crit|critical)\b/.test(lower)) return 'fatal';
  if (/\b(error|err|exception|traceback|failed|oom)\b/.test(lower)) return 'error';
  if (/\b(warn|warning|deprecated|retry|timeout)\b/.test(lower)) return 'warn';
  if (/\b(debug|dbg)\b/.test(lower)) return 'debug';
  if (/\b(trace)\b/.test(lower)) return 'trace';
  if (/\b(info|started|listening|ready|connected|ok)\b/.test(lower)) return 'info';
  return stream === 'stderr' ? 'warn' : 'info';
}

export function tryParseJson(text: string): Record<string, unknown> | undefined {
  const trimmed = text.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return undefined;
  try {
    const obj = JSON.parse(trimmed);
    return obj && typeof obj === 'object' && !Array.isArray(obj) ? (obj as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

export function parseRawLogLine(
  containerId: string,
  containerName: string,
  rawLine: string,
  stream: 'stdout' | 'stderr' = 'stdout'
): LogEntry {
  const clean = stripAnsi(rawLine).replace(/\r$/, '');
  const tsMatch = clean.match(TIMESTAMP_PREFIX_REGEX);
  const timestamp = tsMatch ? tsMatch[1] : new Date().toISOString();
  const body = tsMatch ? tsMatch[2] : clean;
  const json = tryParseJson(body);
  const message =
    json && typeof json.msg === 'string'
      ? json.msg
      : json && typeof json.message === 'string'
        ? json.message
        : body;

  seq += 1;
  return {
    id: `${containerId.slice(0, 8)}-${Date.now()}-${seq}`,
    containerId,
    containerName,
    timestamp,
    stream,
    level: detectLogLevel(body, stream, json),
    message,
    raw: body,
    json,
  };
}

/**
 * Decodes Docker's 8-byte multiplexed stream frames ([stream, 0, 0, 0, uint32BE size] + payload)
 * and keeps any trailing partial frame in a remainder buffer.
 */
export function demuxDockerStream(
  incoming: Buffer,
  remainder: Buffer
): { frames: Array<{ stream: 'stdout' | 'stderr'; text: string }>; nextRemainder: Buffer } {
  const combined = remainder.length > 0 ? Buffer.concat([remainder, incoming]) : incoming;
  const frames: Array<{ stream: 'stdout' | 'stderr'; text: string }> = [];
  let offset = 0;

  while (offset + 8 <= combined.length) {
    const streamType = combined[offset];
    const isDockerHeader =
      (streamType === 1 || streamType === 2 || streamType === 0) &&
      combined[offset + 1] === 0 &&
      combined[offset + 2] === 0 &&
      combined[offset + 3] === 0;

    if (!isDockerHeader) {
      // TTY-enabled containers emit raw UTF-8 without the 8-byte Docker header.
      frames.push({ stream: 'stdout', text: combined.subarray(offset).toString('utf8') });
      return { frames, nextRemainder: Buffer.alloc(0) };
    }

    const payloadSize = combined.readUInt32BE(offset + 4);
    if (offset + 8 + payloadSize > combined.length) {
      break;
    }

    const payload = combined.subarray(offset + 8, offset + 8 + payloadSize).toString('utf8');
    frames.push({
      stream: streamType === 2 ? 'stderr' : 'stdout',
      text: payload,
    });
    offset += 8 + payloadSize;
  }

  return {
    frames,
    nextRemainder: offset < combined.length ? Buffer.from(combined.subarray(offset)) : Buffer.alloc(0),
  };
}
