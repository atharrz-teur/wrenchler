use regex::Regex;
use serde_json::{Map, Value};
use std::collections::{BTreeMap, HashSet};
use std::time::Instant;

use crate::types::{LogEntry, SqlQueryResponse};

#[derive(Debug, Clone)]
enum AggKind {
    Count,
    CountDistinct,
    Min,
    Max,
}

#[derive(Debug, Clone)]
struct SelectField {
    expr: String,
    alias: String,
    agg: Option<AggKind>,
    agg_arg: Option<String>,
}

fn get_field_value(entry: &LogEntry, field_path: &str) -> Option<Value> {
    let f = field_path.trim();
    match f.to_ascii_lowercase().as_str() {
        "id" => Some(Value::String(entry.id.clone())),
        "container" | "containername" | "container_name" => {
            Some(Value::String(entry.container_name.clone()))
        }
        "containerid" | "container_id" => Some(Value::String(entry.container_id.clone())),
        "timestamp" | "time" => Some(Value::String(entry.timestamp.clone())),
        "stream" => Some(Value::String(entry.stream.as_str().to_string())),
        "level" => Some(Value::String(entry.level.as_str().to_string())),
        "message" | "msg" => Some(Value::String(entry.message.clone())),
        "raw" => Some(Value::String(entry.raw.clone())),
        _ => {
            let map = entry.json.as_ref()?;
            if let Some(key) = f.strip_prefix("json.") {
                map.get(key).cloned()
            } else {
                map.get(f).cloned()
            }
        }
    }
}

#[derive(Debug, Clone)]
enum Literal {
    Str(String),
    Num(f64),
    Bool(bool),
}

fn parse_literal(raw: &str) -> Literal {
    let trimmed = raw.trim();
    if (trimmed.starts_with('\'') && trimmed.ends_with('\''))
        || (trimmed.starts_with('"') && trimmed.ends_with('"'))
    {
        if trimmed.len() >= 2 {
            return Literal::Str(trimmed[1..trimmed.len() - 1].to_string());
        }
    }
    if trimmed.eq_ignore_ascii_case("true") {
        return Literal::Bool(true);
    }
    if trimmed.eq_ignore_ascii_case("false") {
        return Literal::Bool(false);
    }
    if !trimmed.is_empty() {
        if let Ok(n) = trimmed.parse::<f64>() {
            return Literal::Num(n);
        }
    }
    Literal::Str(trimmed.to_string())
}

fn literal_to_string(lit: &Literal) -> String {
    match lit {
        Literal::Str(s) => s.clone(),
        Literal::Num(n) => {
            if (n.fract()).abs() < f64::EPSILON {
                format!("{}", *n as i64)
            } else {
                n.to_string()
            }
        }
        Literal::Bool(b) => b.to_string(),
    }
}

fn value_to_string(v: Option<&Value>) -> String {
    match v {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => n.to_string(),
        Some(Value::Bool(b)) => b.to_string(),
        Some(other) => other.to_string(),
    }
}

fn value_to_f64(v: Option<&Value>) -> Option<f64> {
    match v {
        Some(Value::Number(n)) => n.as_f64(),
        Some(Value::String(s)) => s.trim().parse::<f64>().ok(),
        Some(Value::Bool(b)) => Some(if *b { 1.0 } else { 0.0 }),
        _ => None,
    }
}

fn split_outside_quotes(text: &str, keyword_re: &Regex) -> Vec<String> {
    let mut parts = Vec::new();
    let mut in_single = false;
    let mut in_double = false;
    let mut depth = 0i32;
    let mut last = 0usize;

    let chars: Vec<(usize, char)> = text.char_indices().collect();
    let mut idx = 0usize;
    while idx < chars.len() {
        let (byte_pos, ch) = chars[idx];
        if ch == '\'' && !in_double {
            in_single = !in_single;
        } else if ch == '"' && !in_single {
            in_double = !in_double;
        } else if !in_single && !in_double {
            if ch == '(' {
                depth += 1;
            } else if ch == ')' {
                depth = (depth - 1).max(0);
            } else if depth == 0 {
                let slice = &text[byte_pos..];
                if let Some(m) = keyword_re.find(slice) {
                    if m.start() == 0 {
                        let piece = text[last..byte_pos].trim().to_string();
                        if !piece.is_empty() {
                            parts.push(piece);
                        }
                        let target_byte = byte_pos + m.end();
                        while idx < chars.len() && chars[idx].0 < target_byte {
                            idx += 1;
                        }
                        last = target_byte;
                        continue;
                    }
                }
            }
        }
        idx += 1;
    }

    let tail = text[last..].trim().to_string();
    if !tail.is_empty() {
        parts.push(tail);
    }
    parts
}

fn eval_condition(entry: &LogEntry, cond: &str) -> Result<bool, String> {
    let trimmed = cond.trim();
    if trimmed.is_empty() {
        return Ok(true);
    }

    let or_re = Regex::new(r"(?i)^\bOR\b").unwrap();
    let or_parts = split_outside_quotes(trimmed, &or_re);
    if or_parts.len() > 1 {
        for p in or_parts {
            if eval_condition(entry, &p)? {
                return Ok(true);
            }
        }
        return Ok(false);
    }

    let and_re = Regex::new(r"(?i)^\bAND\b").unwrap();
    let and_parts = split_outside_quotes(trimmed, &and_re);
    if and_parts.len() > 1 {
        for p in and_parts {
            if !eval_condition(entry, &p)? {
                return Ok(false);
            }
        }
        return Ok(true);
    }

    if trimmed.starts_with('(') && trimmed.ends_with(')') && trimmed.len() >= 2 {
        return eval_condition(entry, &trimmed[1..trimmed.len() - 1]);
    }

    let in_re = Regex::new(r"(?i)^([a-zA-Z0-9_.]+)\s+(NOT\s+)?IN\s*\(([^)]+)\)$").unwrap();
    if let Some(caps) = in_re.captures(trimmed) {
        let field = &caps[1];
        let is_not = caps.get(2).is_some();
        let val = value_to_string(get_field_value(entry, field).as_ref()).to_lowercase();
        let found = caps[3]
            .split(',')
            .map(|s| literal_to_string(&parse_literal(s)).to_lowercase())
            .any(|cand| cand == val);
        return Ok(if is_not { !found } else { found });
    }

    let like_re = Regex::new(r"(?i)^([a-zA-Z0-9_.]+)\s+(NOT\s+)?(I?LIKE)\s+(.+)$").unwrap();
    if let Some(caps) = like_re.captures(trimmed) {
        let field_val = value_to_string(get_field_value(entry, &caps[1]).as_ref());
        let is_not = caps.get(2).is_some();
        let pat_raw = literal_to_string(&parse_literal(&caps[4]));
        let mut regex_str = String::from("(?i)^");
        for ch in pat_raw.chars() {
            match ch {
                '%' => regex_str.push_str(".*"),
                '_' => regex_str.push('.'),
                other => regex_str.push_str(&regex::escape(&other.to_string())),
            }
        }
        regex_str.push('$');
        let matched = Regex::new(&regex_str)
            .map(|re| re.is_match(&field_val))
            .unwrap_or(false);
        return Ok(if is_not { !matched } else { matched });
    }

    let cmp_re = Regex::new(r"^([a-zA-Z0-9_.]+)\s*(!=|<>|>=|<=|=|>|<)\s*(.+)$").unwrap();
    if let Some(caps) = cmp_re.captures(trimmed) {
        let left_raw = get_field_value(entry, &caps[1]);
        let right_lit = parse_literal(&caps[3]);
        let op = &caps[2];

        if let Literal::Num(r_num) = right_lit {
            if let Some(l_num) = value_to_f64(left_raw.as_ref()) {
                return Ok(match op {
                    "=" => (l_num - r_num).abs() < f64::EPSILON,
                    "!=" | "<>" => (l_num - r_num).abs() >= f64::EPSILON,
                    ">" => l_num > r_num,
                    "<" => l_num < r_num,
                    ">=" => l_num >= r_num,
                    "<=" => l_num <= r_num,
                    _ => false,
                });
            }
        }

        let l_str = value_to_string(left_raw.as_ref()).to_lowercase();
        let r_str = literal_to_string(&right_lit).to_lowercase();
        return Ok(match op {
            "=" => l_str == r_str,
            "!=" | "<>" => l_str != r_str,
            ">" => l_str > r_str,
            "<" => l_str < r_str,
            ">=" => l_str >= r_str,
            "<=" => l_str <= r_str,
            _ => false,
        });
    }

    Err(format!("Unsupported WHERE predicate: \"{trimmed}\""))
}

fn parse_select_list(select_clause: &str) -> Vec<SelectField> {
    if select_clause.trim() == "*" {
        return ["timestamp", "container", "level", "stream", "message"]
            .into_iter()
            .map(|col| SelectField {
                expr: col.to_string(),
                alias: col.to_string(),
                agg: None,
                agg_arg: None,
            })
            .collect();
    }

    let comma_re = Regex::new(r"^,").unwrap();
    let as_re = Regex::new(r"(?i)^(.+?)\s+AS\s+([a-zA-Z0-9_]+)$").unwrap();
    let count_distinct_re =
        Regex::new(r"(?i)^COUNT\(\s*DISTINCT\s+([a-zA-Z0-9_.]+)\s*\)$").unwrap();
    let agg_re = Regex::new(r"(?i)^(COUNT|MIN|MAX)\(\s*([*a-zA-Z0-9_.]+)\s*\)$").unwrap();

    split_outside_quotes(select_clause, &comma_re)
        .into_iter()
        .map(|raw_item| {
            let (expr, explicit_alias) = if let Some(caps) = as_re.captures(&raw_item) {
                (caps[1].trim().to_string(), Some(caps[2].to_string()))
            } else {
                (raw_item.trim().to_string(), None)
            };

            if let Some(caps) = count_distinct_re.captures(&expr) {
                let arg = caps[1].to_string();
                let alias = explicit_alias.unwrap_or_else(|| format!("count_distinct_{arg}"));
                return SelectField {
                    expr,
                    alias,
                    agg: Some(AggKind::CountDistinct),
                    agg_arg: Some(arg),
                };
            }

            if let Some((agg, agg_arg, alias)) = agg_re.captures(&expr).map(|caps| {
                let fn_name = caps[1].to_ascii_lowercase();
                let agg = match fn_name.as_str() {
                    "min" => AggKind::Min,
                    "max" => AggKind::Max,
                    _ => AggKind::Count,
                };
                let alias = explicit_alias.clone().unwrap_or_else(|| {
                    let clean: String = expr
                        .to_ascii_lowercase()
                        .chars()
                        .map(|c| if c.is_ascii_alphanumeric() { c } else { '_' })
                        .collect();
                    clean.trim_end_matches('_').to_string()
                });
                (agg, caps[2].to_string(), alias)
            }) {
                return SelectField {
                    expr,
                    alias,
                    agg: Some(agg),
                    agg_arg: Some(agg_arg),
                };
            }

            SelectField {
                alias: explicit_alias.unwrap_or_else(|| expr.clone()),
                expr,
                agg: None,
                agg_arg: None,
            }
        })
        .collect()
}

fn compare_values(a: Option<&Value>, b: Option<&Value>) -> std::cmp::Ordering {
    if let (Some(na), Some(nb)) = (value_to_f64(a), value_to_f64(b)) {
        return na.partial_cmp(&nb).unwrap_or(std::cmp::Ordering::Equal);
    }
    let sa = value_to_string(a);
    let sb = value_to_string(b);
    sa.cmp(&sb)
}

pub fn run_log_sql_query(logs: &[LogEntry], raw_query: &str) -> Result<SqlQueryResponse, String> {
    let t0 = Instant::now();
    let sql = raw_query.trim().trim_end_matches(';').trim();

    let query_re = Regex::new(
        r"(?is)^SELECT\s+(.+?)\s+FROM\s+logs(?:\s+WHERE\s+(.+?))?(?:\s+GROUP\s+BY\s+(.+?))?(?:\s+ORDER\s+BY\s+(.+?))?(?:\s+LIMIT\s+(\d+))?$",
    )
    .unwrap();

    let caps = query_re.captures(sql).ok_or_else(|| {
        "Invalid SQL syntax. Expected: SELECT <cols> FROM logs [WHERE ...] [GROUP BY ...] [ORDER BY ...] [LIMIT N]"
            .to_string()
    })?;

    let select_clause = caps[1].trim();
    let where_clause = caps.get(2).map(|m| m.as_str().trim());
    let group_clause = caps.get(3).map(|m| m.as_str().trim());
    let order_clause = caps.get(4).map(|m| m.as_str().trim());
    let limit = caps
        .get(5)
        .and_then(|m| m.as_str().parse::<usize>().ok())
        .unwrap_or(200)
        .min(1000);

    let fields = parse_select_list(select_clause);
    let mut filtered: Vec<&LogEntry> = Vec::new();
    for entry in logs {
        if let Some(cond) = where_clause {
            if eval_condition(entry, cond)? {
                filtered.push(entry);
            }
        } else {
            filtered.push(entry);
        }
    }

    let has_agg = fields.iter().any(|f| f.agg.is_some());
    let mut result_rows: Vec<Map<String, Value>> = Vec::new();

    if group_clause.is_some() || has_agg {
        let group_cols: Vec<String> = group_clause
            .map(|gc| gc.split(',').map(|s| s.trim().to_string()).collect())
            .unwrap_or_default();

        let mut buckets: BTreeMap<String, Vec<&LogEntry>> = BTreeMap::new();
        for entry in filtered {
            let key = if group_cols.is_empty() {
                String::from("__all__")
            } else {
                group_cols
                    .iter()
                    .map(|col| value_to_string(get_field_value(entry, col).as_ref()))
                    .collect::<Vec<_>>()
                    .join("\x1f")
            };
            buckets.entry(key).or_default().push(entry);
        }

        for bucket in buckets.into_values() {
            let mut row = Map::new();
            for f in &fields {
                if let Some(agg) = &f.agg {
                    let arg = f.agg_arg.as_deref().unwrap_or("*");
                    match agg {
                        AggKind::Count => {
                            let count = if arg == "*" {
                                bucket.len()
                            } else {
                                bucket
                                    .iter()
                                    .filter(|e| get_field_value(e, arg).is_some())
                                    .count()
                            };
                            row.insert(f.alias.clone(), Value::from(count as u64));
                        }
                        AggKind::CountDistinct => {
                            let distinct: HashSet<String> = bucket
                                .iter()
                                .filter_map(|e| {
                                    get_field_value(e, arg).map(|v| value_to_string(Some(&v)))
                                })
                                .collect();
                            row.insert(f.alias.clone(), Value::from(distinct.len() as u64));
                        }
                        AggKind::Min | AggKind::Max => {
                            let mut vals: Vec<String> = bucket
                                .iter()
                                .filter_map(|e| {
                                    get_field_value(e, arg).map(|v| value_to_string(Some(&v)))
                                })
                                .collect();
                            vals.sort();
                            let picked = if matches!(agg, AggKind::Min) {
                                vals.first().cloned().map(Value::String).unwrap_or(Value::Null)
                            } else {
                                vals.last().cloned().map(Value::String).unwrap_or(Value::Null)
                            };
                            row.insert(f.alias.clone(), picked);
                        }
                    }
                } else if let Some(first) = bucket.first() {
                    row.insert(
                        f.alias.clone(),
                        get_field_value(first, &f.expr).unwrap_or(Value::Null),
                    );
                }
            }
            result_rows.push(row);
        }
    } else {
        for entry in filtered {
            let mut row = Map::new();
            for f in &fields {
                row.insert(
                    f.alias.clone(),
                    get_field_value(entry, &f.expr).unwrap_or(Value::Null),
                );
            }
            result_rows.push(row);
        }
    }

    if let Some(ord) = order_clause {
        let ord_re = Regex::new(r"(?i)^([a-zA-Z0-9_.()]+)(?:\s+(ASC|DESC))?$").unwrap();
        if let Some(caps) = ord_re.captures(ord) {
            let col = caps[1].to_string();
            let desc = caps
                .get(2)
                .map(|m| m.as_str().eq_ignore_ascii_case("DESC"))
                .unwrap_or(false);
            result_rows.sort_by(|a, b| {
                let ord = compare_values(a.get(&col), b.get(&col));
                if desc {
                    ord.reverse()
                } else {
                    ord
                }
            });
        }
    }

    result_rows.truncate(limit);
    let row_count = result_rows.len();
    let elapsed_ms = (t0.elapsed().as_secs_f64() * 1000.0 * 100.0).round() / 100.0;

    Ok(SqlQueryResponse {
        columns: fields.into_iter().map(|f| f.alias).collect(),
        rows: result_rows,
        row_count,
        scanned_logs: logs.len(),
        elapsed_ms,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::{LogLevel, LogStream};

    #[test]
    fn executes_where_group_count_order_and_limit() {
        let mut json1 = Map::new();
        json1.insert("status".into(), Value::from(504));
        let mut json2 = Map::new();
        json2.insert("status".into(), Value::from(500));

        let logs = vec![
            LogEntry {
                id: "1".into(),
                container_id: "c1".into(),
                container_name: "mandupacapo-web-a".into(),
                timestamp: "2026-12-17T08:00:00Z".into(),
                stream: LogStream::Stderr,
                level: LogLevel::Error,
                message: "upstream timeout".into(),
                raw: "upstream timeout".into(),
                json: Some(json1),
            },
            LogEntry {
                id: "2".into(),
                container_id: "c1".into(),
                container_name: "mandupacapo-web-a".into(),
                timestamp: "2026-12-17T08:00:01Z".into(),
                stream: LogStream::Stdout,
                level: LogLevel::Info,
                message: "healthcheck ok".into(),
                raw: "healthcheck ok".into(),
                json: None,
            },
            LogEntry {
                id: "3".into(),
                container_id: "c2".into(),
                container_name: "mysql_db".into(),
                timestamp: "2026-12-17T08:00:02Z".into(),
                stream: LogStream::Stderr,
                level: LogLevel::Error,
                message: "lock wait".into(),
                raw: "lock wait".into(),
                json: Some(json2),
            },
        ];

        let grouped = run_log_sql_query(
            &logs,
            "SELECT level, COUNT(*) AS total FROM logs GROUP BY level ORDER BY total DESC",
        )
        .unwrap();
        assert_eq!(grouped.rows[0].get("level").and_then(|v| v.as_str()), Some("error"));
        assert_eq!(grouped.rows[0].get("total").and_then(|v| v.as_u64()), Some(2));

        let filtered = run_log_sql_query(
            &logs,
            "SELECT container, message FROM logs WHERE level = 'error' AND json.status = 504 LIMIT 1",
        )
        .unwrap();
        assert_eq!(filtered.row_count, 1);
        assert_eq!(
            filtered.rows[0].get("container").and_then(|v| v.as_str()),
            Some("mandupacapo-web-a")
        );
    }
}
