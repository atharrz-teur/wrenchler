import type { LogEntry, SqlQueryResponse } from '../../shared/types.js';

interface SelectField {
  expr: string;
  alias: string;
  agg?: 'count' | 'count_distinct' | 'min' | 'max';
  aggArg?: string;
}

function getFieldValue(entry: LogEntry, fieldPath: string): unknown {
  const f = fieldPath.trim();
  switch (f.toLowerCase()) {
    case 'id':
      return entry.id;
    case 'container':
    case 'containername':
    case 'container_name':
      return entry.containerName;
    case 'containerid':
    case 'container_id':
      return entry.containerId;
    case 'timestamp':
    case 'time':
      return entry.timestamp;
    case 'stream':
      return entry.stream;
    case 'level':
      return entry.level;
    case 'message':
    case 'msg':
      return entry.message;
    case 'raw':
      return entry.raw;
    default: {
      if (f.startsWith('json.') && entry.json) {
        const key = f.slice(5);
        return entry.json[key];
      }
      if (entry.json && f in entry.json) {
        return entry.json[f];
      }
      return undefined;
    }
  }
}

function parseLiteral(raw: string): string | number | boolean {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith("'") && trimmed.endsWith("'")) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
  ) {
    return trimmed.slice(1, -1);
  }
  if (trimmed.toLowerCase() === 'true') return true;
  if (trimmed.toLowerCase() === 'false') return false;
  const num = Number(trimmed);
  if (!Number.isNaN(num) && trimmed !== '') return num;
  return trimmed;
}

function splitOutsideQuotes(text: string, keywordRegex: RegExp): string[] {
  const parts: string[] = [];
  let inSingle = false;
  let inDouble = false;
  let depth = 0;
  let last = 0;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (!inSingle && !inDouble) {
      if (ch === '(') depth++;
      else if (ch === ')') depth = Math.max(0, depth - 1);
      else if (depth === 0) {
        const slice = text.slice(i);
        const match = slice.match(keywordRegex);
        if (match && match.index === 0) {
          parts.push(text.slice(last, i).trim());
          i += match[0].length - 1;
          last = i + 1;
        }
      }
    }
  }
  parts.push(text.slice(last).trim());
  return parts.filter(Boolean);
}

function evalCondition(entry: LogEntry, cond: string): boolean {
  const trimmed = cond.trim();
  if (!trimmed) return true;

  const orParts = splitOutsideQuotes(trimmed, /^\bOR\b/i);
  if (orParts.length > 1) {
    return orParts.some((p) => evalCondition(entry, p));
  }

  const andParts = splitOutsideQuotes(trimmed, /^\bAND\b/i);
  if (andParts.length > 1) {
    return andParts.every((p) => evalCondition(entry, p));
  }

  // Strip wrapping parentheses
  if (trimmed.startsWith('(') && trimmed.endsWith(')')) {
    return evalCondition(entry, trimmed.slice(1, -1));
  }

  const inMatch = trimmed.match(/^([a-zA-Z0-9_.]+)\s+(NOT\s+)?IN\s*\(([^)]+)\)$/i);
  if (inMatch) {
    const val = String(getFieldValue(entry, inMatch[1]) ?? '').toLowerCase();
    const candidates = inMatch[3].split(',').map((s) => String(parseLiteral(s)).toLowerCase());
    const found = candidates.includes(val);
    return inMatch[2] ? !found : found;
  }

  const likeMatch = trimmed.match(/^([a-zA-Z0-9_.]+)\s+(NOT\s+)?(I?LIKE)\s+(.+)$/i);
  if (likeMatch) {
    const fieldVal = String(getFieldValue(entry, likeMatch[1]) ?? '');
    const patternRaw = String(parseLiteral(likeMatch[4]));
    const escaped = patternRaw
      .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
      .replace(/%/g, '.*')
      .replace(/_/g, '.');
    const regex = new RegExp(`^${escaped}$`, 'i');
    const matched = regex.test(fieldVal);
    return likeMatch[2] ? !matched : matched;
  }

  const cmpMatch = trimmed.match(/^([a-zA-Z0-9_.]+)\s*(!=|<>|>=|<=|=|>|<)\s*(.+)$/);
  if (cmpMatch) {
    const leftRaw = getFieldValue(entry, cmpMatch[1]);
    const rightLit = parseLiteral(cmpMatch[3]);
    const op = cmpMatch[2];

    if (typeof rightLit === 'number' && leftRaw !== undefined && !Number.isNaN(Number(leftRaw))) {
      const l = Number(leftRaw);
      if (op === '=') return l === rightLit;
      if (op === '!=' || op === '<>') return l !== rightLit;
      if (op === '>') return l > rightLit;
      if (op === '<') return l < rightLit;
      if (op === '>=') return l >= rightLit;
      if (op === '<=') return l <= rightLit;
    }

    const lStr = String(leftRaw ?? '').toLowerCase();
    const rStr = String(rightLit).toLowerCase();
    if (op === '=') return lStr === rStr;
    if (op === '!=' || op === '<>') return lStr !== rStr;
    if (op === '>') return lStr > rStr;
    if (op === '<') return lStr < rStr;
    if (op === '>=') return lStr >= rStr;
    if (op === '<=') return lStr <= rStr;
  }

  throw new Error(`Unsupported WHERE predicate: "${trimmed}"`);
}

function parseSelectList(selectClause: string): SelectField[] {
  if (selectClause.trim() === '*') {
    return [
      { expr: 'timestamp', alias: 'timestamp' },
      { expr: 'container', alias: 'container' },
      { expr: 'level', alias: 'level' },
      { expr: 'stream', alias: 'stream' },
      { expr: 'message', alias: 'message' },
    ];
  }

  return splitOutsideQuotes(selectClause, /^,/).map((rawItem) => {
    const asMatch = rawItem.match(/^(.+?)\s+AS\s+([a-zA-Z0-9_]+)$/i);
    const expr = (asMatch ? asMatch[1] : rawItem).trim();
    const explicitAlias = asMatch?.[2];

    const countDistinct = expr.match(/^COUNT\(\s*DISTINCT\s+([a-zA-Z0-9_.]+)\s*\)$/i);
    if (countDistinct) {
      return {
        expr,
        alias: explicitAlias ?? `count_distinct_${countDistinct[1]}`,
        agg: 'count_distinct',
        aggArg: countDistinct[1],
      };
    }

    const aggMatch = expr.match(/^(COUNT|MIN|MAX)\(\s*([*a-zA-Z0-9_.]+)\s*\)$/i);
    if (aggMatch) {
      const fn = aggMatch[1].toLowerCase() as 'count' | 'min' | 'max';
      return {
        expr,
        alias: explicitAlias ?? expr.toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/_$/, ''),
        agg: fn,
        aggArg: aggMatch[2],
      };
    }

    return {
      expr,
      alias: explicitAlias ?? expr,
    };
  });
}

export function runLogSqlQuery(logs: LogEntry[], rawQuery: string): SqlQueryResponse {
  const t0 = performance.now();
  const sql = rawQuery.trim().replace(/;+\s*$/, '');
  const match = sql.match(
    /^SELECT\s+([\s\S]+?)\s+FROM\s+logs(?:\s+WHERE\s+([\s\S]+?))?(?:\s+GROUP\s+BY\s+([\s\S]+?))?(?:\s+ORDER\s+BY\s+([\s\S]+?))?(?:\s+LIMIT\s+(\d+))?$/i
  );

  if (!match) {
    throw new Error(
      'Invalid SQL syntax. Expected: SELECT <cols> FROM logs [WHERE ...] [GROUP BY ...] [ORDER BY ...] [LIMIT N]'
    );
  }

  const [, selectClause, whereClause, groupClause, orderClause, limitStr] = match;
  const fields = parseSelectList(selectClause);
  const filtered = whereClause ? logs.filter((e) => evalCondition(e, whereClause)) : logs;

  const hasAgg = fields.some((f) => Boolean(f.agg));
  let resultRows: Array<Record<string, unknown>> = [];

  if (groupClause || hasAgg) {
    const groupCols = groupClause ? groupClause.split(',').map((s) => s.trim()) : [];
    const buckets = new Map<string, LogEntry[]>();

    for (const entry of filtered) {
      const key =
        groupCols.length > 0
          ? JSON.stringify(groupCols.map((col) => getFieldValue(entry, col) ?? null))
          : '__all__';
      const arr = buckets.get(key) ?? [];
      arr.push(entry);
      buckets.set(key, arr);
    }

    for (const bucket of buckets.values()) {
      const row: Record<string, unknown> = {};
      for (const f of fields) {
        if (f.agg === 'count') {
          row[f.alias] =
            f.aggArg === '*'
              ? bucket.length
              : bucket.filter((e) => getFieldValue(e, f.aggArg!) !== undefined).length;
        } else if (f.agg === 'count_distinct') {
          const uniq = new Set(bucket.map((e) => String(getFieldValue(e, f.aggArg!) ?? '')));
          row[f.alias] = uniq.size;
        } else if (f.agg === 'min' || f.agg === 'max') {
          const vals = bucket
            .map((e) => getFieldValue(e, f.aggArg!))
            .filter((v) => v !== undefined && v !== null);
          vals.sort((a, b) => (String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0));
          row[f.alias] = vals.length === 0 ? null : f.agg === 'min' ? vals[0] : vals[vals.length - 1];
        } else {
          row[f.alias] = bucket[0] ? getFieldValue(bucket[0], f.expr) ?? null : null;
        }
      }
      resultRows.push(row);
    }
  } else {
    resultRows = filtered.map((entry) => {
      const row: Record<string, unknown> = {};
      for (const f of fields) {
        row[f.alias] = getFieldValue(entry, f.expr) ?? null;
      }
      return row;
    });
  }

  if (orderClause) {
    const [orderFieldRaw, orderDirRaw] = orderClause.trim().split(/\s+/);
    const desc = (orderDirRaw ?? 'ASC').toUpperCase() === 'DESC';
    resultRows.sort((a, b) => {
      const av = a[orderFieldRaw];
      const bv = b[orderFieldRaw];
      if (typeof av === 'number' && typeof bv === 'number') {
        return desc ? bv - av : av - bv;
      }
      const as = String(av ?? '');
      const bs = String(bv ?? '');
      return desc ? bs.localeCompare(as) : as.localeCompare(bs);
    });
  }

  const limit = limitStr ? Math.min(2000, Math.max(1, Number(limitStr))) : 500;
  const sliced = resultRows.slice(0, limit);

  return {
    columns: fields.map((f) => f.alias),
    rows: sliced,
    rowCount: sliced.length,
    scannedLogs: logs.length,
    elapsedMs: Number((performance.now() - t0).toFixed(2)),
  };
}
