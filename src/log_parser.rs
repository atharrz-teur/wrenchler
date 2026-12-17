use chrono::{DateTime, Utc};
use rand::Rng;
use regex::Regex;
use std::sync::OnceLock;

use crate::types::{LogEntry, LogLevel, LogStream};

#[cfg(test)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DemuxFrame {
    pub stream: LogStream,
    pub text: String,
}

fn ansi_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\x1b\[[0-9;]*[a-zA-Z]|\x1b\][^\x07]*\x07").unwrap())
}

fn leading_ts_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^(\d{4}-\d{2}-\d{2}T[\d:.]+Z?)\s+(.*)$").unwrap())
}

pub fn strip_ansi(input: &str) -> String {
    ansi_re().replace_all(input, "").into_owned()
}

pub fn detect_log_level(text: &str, stream: LogStream) -> LogLevel {
    let lower = text.to_lowercase();
    if lower.contains("fatal") || lower.contains("panic") || lower.contains("crit") {
        return LogLevel::Fatal;
    }
    if lower.contains("error") || lower.contains("err]") || lower.contains("exception") {
        return LogLevel::Error;
    }
    if lower.contains("warn") {
        return LogLevel::Warn;
    }
    if lower.contains("trace") {
        return LogLevel::Trace;
    }
    if lower.contains("debug") {
        return LogLevel::Debug;
    }
    if lower.contains("info") {
        return LogLevel::Info;
    }
    if stream == LogStream::Stderr {
        LogLevel::Warn
    } else {
        LogLevel::Info
    }
}

pub fn parse_raw_log_line(
    container_id: &str,
    container_name: &str,
    raw_line: &str,
    stream: LogStream,
) -> LogEntry {
    let clean = strip_ansi(raw_line).trim_end_matches('\r').to_string();
    let mut timestamp = Utc::now().to_rfc3339();
    let mut body = clean.clone();

    if let Some(caps) = leading_ts_re().captures(&clean) {
        if let Some(m1) = caps.get(1) {
            if let Ok(dt) = DateTime::parse_from_rfc3339(m1.as_str()) {
                timestamp = dt.with_timezone(&Utc).to_rfc3339();
            } else if let Ok(dt) = DateTime::parse_from_rfc3339(&format!("{}Z", m1.as_str())) {
                timestamp = dt.with_timezone(&Utc).to_rfc3339();
            }
        }
        if let Some(m2) = caps.get(2) {
            body = m2.as_str().to_string();
        }
    }

    let mut json_map: Option<serde_json::Map<String, serde_json::Value>> = None;
    let mut level = detect_log_level(&body, stream);
    let mut message = body.clone();

    let trimmed = body.trim();
    if trimmed.starts_with('{') && trimmed.ends_with('}') {
        if let Ok(serde_json::Value::Object(obj)) = serde_json::from_str::<serde_json::Value>(trimmed)
        {
            let lvl_raw = obj
                .get("level")
                .or_else(|| obj.get("severity"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            if !lvl_raw.is_empty() {
                level = detect_log_level(lvl_raw, stream);
            }
            if let Some(msg) = obj
                .get("msg")
                .or_else(|| obj.get("message"))
                .and_then(|v| v.as_str())
            {
                message = msg.to_string();
            }
            json_map = Some(obj);
        }
    }

    let suffix: u32 = rand::thread_rng().gen_range(0x1000..=0xffff);
    let short_cid: String = container_id.chars().take(8).collect();
    let id = format!("{short_cid}-{}-{suffix:x}", Utc::now().timestamp_millis());

    LogEntry {
        id,
        container_id: container_id.to_string(),
        container_name: container_name.to_string(),
        timestamp,
        stream,
        level,
        message,
        raw: clean,
        json: json_map,
    }
}

/// Decodes Docker's 8-byte multiplexed stream header (`[type,0,0,0,len:u32be][payload]`),
/// preserving incomplete frame tail bytes in `next_remainder`.
#[cfg(test)]
pub fn demux_docker_stream(chunk: &[u8], remainder: &[u8]) -> (Vec<DemuxFrame>, Vec<u8>) {
    let mut buf = Vec::with_capacity(remainder.len() + chunk.len());
    buf.extend_from_slice(remainder);
    buf.extend_from_slice(chunk);

    let mut frames = Vec::new();
    let mut offset = 0usize;

    while offset + 8 <= buf.len() {
        let stream_byte = buf[offset];
        let payload_len = u32::from_be_bytes([
            buf[offset + 4],
            buf[offset + 5],
            buf[offset + 6],
            buf[offset + 7],
        ]) as usize;

        if !(stream_byte == 1 || stream_byte == 2 || stream_byte == 0)
            || buf[offset + 1] != 0
            || buf[offset + 2] != 0
            || buf[offset + 3] != 0
        {
            frames.push(DemuxFrame {
                stream: LogStream::Stdout,
                text: String::from_utf8_lossy(&buf[offset..]).into_owned(),
            });
            offset = buf.len();
            break;
        }

        if offset + 8 + payload_len > buf.len() {
            break;
        }

        let slice = &buf[offset + 8..offset + 8 + payload_len];
        frames.push(DemuxFrame {
            stream: if stream_byte == 2 {
                LogStream::Stderr
            } else {
                LogStream::Stdout
            },
            text: String::from_utf8_lossy(slice).into_owned(),
        });
        offset += 8 + payload_len;
    }

    (frames, buf[offset..].to_vec())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_frame(stream_type: u8, text: &str) -> Vec<u8> {
        let payload = text.as_bytes();
        let mut out = vec![stream_type, 0, 0, 0];
        out.extend_from_slice(&(payload.len() as u32).to_be_bytes());
        out.extend_from_slice(payload);
        out
    }

    #[test]
    fn demuxes_split_multiplexed_frames() {
        let mut full = make_frame(1, "2026-12-17T07:00:00.000Z stdout line\n");
        full.extend_from_slice(&make_frame(2, "2026-12-17T07:00:01.000Z stderr warning\n"));
        let cut = full.len() - 6;
        let (f1, rem1) = demux_docker_stream(&full[..cut], &[]);
        assert_eq!(f1.len(), 1);
        assert_eq!(f1[0].stream, LogStream::Stdout);
        let (f2, rem2) = demux_docker_stream(&full[cut..], &rem1);
        assert!(rem2.is_empty());
        assert_eq!(f2.len(), 1);
        assert_eq!(f2[0].stream, LogStream::Stderr);
    }

    #[test]
    fn parses_ansi_json_and_stderr_warning() {
        let entry = parse_raw_log_line(
            "abc123456789",
            "api",
            "2026-12-17T07:10:00.000Z \x1b[32m{\"level\":\"error\",\"msg\":\"db pool exhausted\",\"code\":503}\x1b[0m",
            LogStream::Stdout,
        );
        assert_eq!(entry.level, LogLevel::Error);
        assert_eq!(entry.message, "db pool exhausted");
        assert_eq!(entry.json.as_ref().and_then(|m| m.get("code")).and_then(|v| v.as_i64()), Some(503));

        let stderr_entry = parse_raw_log_line("abc123456789", "api", "slow query", LogStream::Stderr);
        assert_eq!(stderr_entry.level, LogLevel::Warn);
    }
}
