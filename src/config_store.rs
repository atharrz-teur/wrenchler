use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use chrono::Utc;
use hmac::{Hmac, Mac};
use rand::RngCore;
use scrypt::{scrypt, Params};
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::RwLock;

use crate::types::{
    AlertDestination, AlertKind, AlertRule, DestinationKind, HostConfigEntry, HostKind,
    PruneScheduleConfig, ScheduleCadence, SecuritySettings, UpdateScheduleConfig, UpdateScope,
    WrenchlerInstanceConfig,
};

type HmacSha256 = Hmac<Sha256>;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredSecurity {
    auth_enabled: bool,
    username: String,
    password_hash: Option<String>,
    enable_actions: bool,
    enable_shell: bool,
    session_secret: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredConfigFile {
    security: StoredSecurity,
    hosts: Vec<HostConfigEntry>,
    alerts: Vec<AlertRule>,
    destinations: Vec<AlertDestination>,
    prune_schedule: PruneScheduleConfig,
    update_schedule: UpdateScheduleConfig,
}

fn default_alerts() -> Vec<AlertRule> {
    let items: [(&str, &str, AlertKind, &str, u64, u64); 11] = [
        ("alert-oom", "Container killed (OOM)", AlertKind::Event, "event == \"oom\"", 0, 300),
        ("alert-unhealthy", "Container became unhealthy", AlertKind::Event, "event == \"health_status\" && status == \"unhealthy\"", 0, 300),
        ("alert-exit-err", "Container exited with an error", AlertKind::Event, "event == \"die\" && exitCode != 0", 0, 300),
        ("alert-restart", "Container restarted", AlertKind::Event, "event == \"restart\"", 0, 300),
        ("alert-updated", "Container updated", AlertKind::Event, "event == \"update\"", 0, 60),
        ("alert-high-cpu", "Sustained high CPU", AlertKind::Metric, "cpu > 85", 300, 3600),
        ("alert-high-mem", "Sustained high memory", AlertKind::Metric, "memory > 88", 300, 3600),
        ("alert-disk-low", "Host disk usage above 88%", AlertKind::Metric, "diskPercent > 88", 60, 3600),
        ("alert-vol-low", "Host storage below 1 GB free", AlertKind::Metric, "diskFreeGB < 1", 60, 3600),
        ("alert-log-error", "Error log line", AlertKind::Log, "level == \"error\"", 0, 600),
        ("alert-log-fatal", "Fatal log line", AlertKind::Log, "level == \"fatal\"", 0, 180),
    ];

    items
        .into_iter()
        .map(|(id, name, kind, expr, win, cd)| AlertRule {
            id: id.into(),
            name: name.into(),
            kind,
            enabled: true,
            container_filter: "*".into(),
            expression: expr.into(),
            window_seconds: win,
            cooldown_seconds: cd,
            triggered_count: 0,
            last_triggered_at: None,
        })
        .collect()
}

fn hex_encode(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn hex_decode(hex: &str) -> Option<Vec<u8>> {
    if hex.len() % 2 != 0 {
        return None;
    }
    (0..hex.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&hex[i..i + 2], 16).ok())
        .collect()
}

fn random_hex(bytes_len: usize) -> String {
    let mut buf = vec![0u8; bytes_len];
    rand::thread_rng().fill_bytes(&mut buf);
    hex_encode(&buf)
}

fn hash_password(password: &str) -> String {
    let mut salt = [0u8; 16];
    rand::thread_rng().fill_bytes(&mut salt);
    let mut key = [0u8; 64];
    let params = Params::new(14, 8, 1, 64).expect("valid scrypt params");
    scrypt(password.as_bytes(), &salt, &params, &mut key).expect("scrypt derivation");
    format!("{}:{}", hex_encode(&salt), hex_encode(&key))
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn verify_password_hash(password: &str, stored: &str) -> bool {
    let Some((salt_hex, key_hex)) = stored.split_once(':') else {
        return false;
    };
    let Some(expected) = hex_decode(key_hex) else {
        return false;
    };
    let params = Params::new(14, 8, 1, expected.len()).expect("valid scrypt params");

    // 1. Standard raw salt bytes (Rust-created hashes)
    if let Some(salt_bytes) = hex_decode(salt_hex) {
        let mut derived = vec![0u8; expected.len()];
        if scrypt(password.as_bytes(), &salt_bytes, &params, &mut derived).is_ok()
            && constant_time_eq(&derived, &expected)
        {
            return true;
        }
    }

    // 2. ASCII hex salt string (Node crypto.scryptSync compatibility for migrated configs)
    let mut derived_ascii = vec![0u8; expected.len()];
    scrypt(password.as_bytes(), salt_hex.as_bytes(), &params, &mut derived_ascii).is_ok()
        && constant_time_eq(&derived_ascii, &expected)
}

fn create_defaults() -> StoredConfigFile {
    let env_user = std::env::var("WRENCHLER_USERNAME")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let env_pass = std::env::var("WRENCHLER_PASSWORD")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let enable_actions = std::env::var("WRENCHLER_ENABLE_ACTIONS")
        .map(|v| v != "false")
        .unwrap_or(true);
    let enable_shell = std::env::var("WRENCHLER_ENABLE_SHELL")
        .map(|v| v != "false")
        .unwrap_or(true);

    StoredConfigFile {
        security: StoredSecurity {
            auth_enabled: env_user.is_some() && env_pass.is_some(),
            username: env_user.unwrap_or_else(|| "admin".into()),
            password_hash: env_pass.as_deref().map(hash_password),
            enable_actions,
            enable_shell,
            session_secret: random_hex(32),
        },
        hosts: vec![HostConfigEntry {
            id: "local".into(),
            name: "Local Docker".into(),
            kind: HostKind::Local,
            endpoint: "local".into(),
            token: None,
            added_at: Utc::now().to_rfc3339(),
        }],
        alerts: default_alerts(),
        destinations: vec![],
        prune_schedule: PruneScheduleConfig {
            enabled: false,
            cadence: ScheduleCadence::Daily,
            hour: 3,
            include_dangling_images: true,
            include_stopped_containers: true,
            include_build_cache: true,
            last_run_at: None,
            last_reclaimed_bytes: None,
        },
        update_schedule: UpdateScheduleConfig {
            enabled: false,
            cadence: ScheduleCadence::Weekly,
            hour: 4,
            scope: UpdateScope::Labelled,
            last_run_at: None,
            last_updated_count: None,
        },
    }
}

pub struct ConfigStore {
    file_path: PathBuf,
    data: RwLock<StoredConfigFile>,
}

impl ConfigStore {
    pub fn new(custom_path: Option<PathBuf>) -> Self {
        let data_dir = std::env::var("WRENCHLER_DATA_DIR")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| {
                if Path::new("/app").exists() {
                    PathBuf::from("/app/data")
                } else {
                    std::env::current_dir()
                        .unwrap_or_else(|_| PathBuf::from("."))
                        .join("data")
                }
            });
        let file_path = custom_path.unwrap_or_else(|| data_dir.join("wrenchler-config.json"));
        let loaded = Self::load_or_init(&file_path);
        Self {
            file_path,
            data: RwLock::new(loaded),
        }
    }

    fn load_or_init(file_path: &Path) -> StoredConfigFile {
        if let Ok(raw) = fs::read_to_string(file_path) {
            if let Ok(mut parsed) = serde_json::from_str::<StoredConfigFile>(&raw) {
                let defaults = create_defaults();
                if parsed.hosts.is_empty() {
                    parsed.hosts = defaults.hosts;
                }
                if parsed.alerts.is_empty() {
                    parsed.alerts = defaults.alerts;
                }
                if parsed.security.session_secret.is_empty() {
                    parsed.security.session_secret = defaults.security.session_secret;
                }
                return parsed;
            }
        }
        let fresh = create_defaults();
        Self::write_file(file_path, &fresh);
        fresh
    }

    fn write_file(file_path: &Path, data: &StoredConfigFile) {
        if let Some(parent) = file_path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        if let Ok(json) = serde_json::to_string_pretty(data) {
            let _ = fs::write(file_path, json);
        }
    }

    fn persist(&self, data: &StoredConfigFile) {
        Self::write_file(&self.file_path, data);
    }

    pub fn get_public_config(&self) -> WrenchlerInstanceConfig {
        let g = self.data.read().unwrap();
        WrenchlerInstanceConfig {
            security: SecuritySettings {
                auth_enabled: g.security.auth_enabled,
                username: g.security.username.clone(),
                enable_actions: g.security.enable_actions,
                enable_shell: g.security.enable_shell,
            },
            hosts: g.hosts.clone(),
            alerts: g.alerts.clone(),
            destinations: g.destinations.clone(),
            prune_schedule: g.prune_schedule.clone(),
            update_schedule: g.update_schedule.clone(),
        }
    }

    pub fn get_security(&self) -> (SecuritySettings, bool) {
        let g = self.data.read().unwrap();
        (
            SecuritySettings {
                auth_enabled: g.security.auth_enabled,
                username: g.security.username.clone(),
                enable_actions: g.security.enable_actions,
                enable_shell: g.security.enable_shell,
            },
            g.security.password_hash.is_some(),
        )
    }

    pub fn update_security(
        &self,
        auth_enabled: Option<bool>,
        username: Option<String>,
        password: Option<String>,
        enable_actions: Option<bool>,
        enable_shell: Option<bool>,
    ) -> Result<(SecuritySettings, bool), String> {
        let mut g = self.data.write().unwrap();
        if let Some(u) = username {
            let trimmed = u.trim();
            if !trimmed.is_empty() {
                g.security.username = trimmed.to_string();
            }
        }
        if let Some(p) = password {
            if !p.trim().is_empty() {
                g.security.password_hash = Some(hash_password(&p));
            }
        }
        if let Some(ae) = auth_enabled {
            if ae && g.security.password_hash.is_none() {
                return Err("Set a password before enabling login authentication".into());
            }
            g.security.auth_enabled = ae;
        }
        if let Some(ea) = enable_actions {
            g.security.enable_actions = ea;
        }
        if let Some(es) = enable_shell {
            g.security.enable_shell = es;
        }
        self.persist(&g);
        let has_pw = g.security.password_hash.is_some();
        let sec = SecuritySettings {
            auth_enabled: g.security.auth_enabled,
            username: g.security.username.clone(),
            enable_actions: g.security.enable_actions,
            enable_shell: g.security.enable_shell,
        };
        Ok((sec, has_pw))
    }

    pub fn verify_credentials(&self, username: &str, password: &str) -> bool {
        let g = self.data.read().unwrap();
        if !g.security.auth_enabled {
            return true;
        }
        if username.trim() != g.security.username {
            return false;
        }
        match &g.security.password_hash {
            Some(hash) => verify_password_hash(password, hash),
            None => false,
        }
    }

    pub fn sign_session_token(&self, username: &str) -> String {
        let g = self.data.read().unwrap();
        let exp = Utc::now().timestamp_millis() + 7 * 86_400_000;
        let payload_json = serde_json::json!({ "u": username, "exp": exp }).to_string();
        let payload = URL_SAFE_NO_PAD.encode(payload_json.as_bytes());
        let mut mac = HmacSha256::new_from_slice(g.security.session_secret.as_bytes())
            .expect("HMAC accepts any key size");
        mac.update(payload.as_bytes());
        let sig = URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes());
        format!("{payload}.{sig}")
    }

    pub fn verify_session_token(&self, token: &str) -> Option<String> {
        let (payload, sig) = token.split_once('.')?;
        if payload.is_empty() || sig.is_empty() {
            return None;
        }
        let g = self.data.read().unwrap();
        let mut mac = HmacSha256::new_from_slice(g.security.session_secret.as_bytes()).ok()?;
        mac.update(payload.as_bytes());
        let expected = URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes());
        if !constant_time_eq(sig.as_bytes(), expected.as_bytes()) {
            return None;
        }
        let raw_bytes = URL_SAFE_NO_PAD.decode(payload.as_bytes()).ok()?;
        let val: serde_json::Value = serde_json::from_slice(&raw_bytes).ok()?;
        let user = val.get("u")?.as_str()?.to_string();
        let exp = val.get("exp")?.as_i64()?;
        if Utc::now().timestamp_millis() > exp {
            return None;
        }
        Some(user)
    }

    pub fn get_hosts(&self) -> Vec<HostConfigEntry> {
        self.data.read().unwrap().hosts.clone()
    }

    pub fn add_host(
        &self,
        name: String,
        kind: HostKind,
        endpoint: String,
        token: Option<String>,
    ) -> HostConfigEntry {
        let mut g = self.data.write().unwrap();
        let created = HostConfigEntry {
            id: format!("host-{}", random_hex(4)),
            name,
            kind,
            endpoint,
            token,
            added_at: Utc::now().to_rfc3339(),
        };
        g.hosts.push(created.clone());
        self.persist(&g);
        created
    }

    pub fn remove_host(&self, id: &str) -> Result<bool, String> {
        if id == "local" {
            return Err("Cannot remove the primary local Docker host".into());
        }
        let mut g = self.data.write().unwrap();
        let before = g.hosts.len();
        g.hosts.retain(|h| h.id != id);
        let changed = g.hosts.len() != before;
        if changed {
            self.persist(&g);
        }
        Ok(changed)
    }

    pub fn get_alerts(&self) -> Vec<AlertRule> {
        self.data.read().unwrap().alerts.clone()
    }

    pub fn upsert_alert(
        &self,
        id: Option<String>,
        name: String,
        kind: AlertKind,
        enabled: Option<bool>,
        container_filter: Option<String>,
        expression: String,
        window_seconds: Option<u64>,
        cooldown_seconds: Option<u64>,
    ) -> AlertRule {
        let mut g = self.data.write().unwrap();
        if let Some(ref existing_id) = id {
            if let Some(existing) = g.alerts.iter_mut().find(|a| &a.id == existing_id) {
                existing.name = name;
                existing.kind = kind;
                existing.expression = expression;
                if let Some(en) = enabled {
                    existing.enabled = en;
                }
                if let Some(cf) = container_filter {
                    existing.container_filter = cf;
                }
                if let Some(w) = window_seconds {
                    existing.window_seconds = w;
                }
                if let Some(cd) = cooldown_seconds {
                    existing.cooldown_seconds = cd;
                }
                let out = existing.clone();
                self.persist(&g);
                return out;
            }
        }
        let created = AlertRule {
            id: format!("alert-{}", random_hex(4)),
            name,
            kind,
            enabled: enabled.unwrap_or(true),
            container_filter: container_filter.unwrap_or_else(|| "*".into()),
            expression,
            window_seconds: window_seconds.unwrap_or(0),
            cooldown_seconds: cooldown_seconds.unwrap_or(300),
            triggered_count: 0,
            last_triggered_at: None,
        };
        g.alerts.push(created.clone());
        self.persist(&g);
        created
    }

    pub fn toggle_alert(&self, id: &str, enabled: bool) -> Option<AlertRule> {
        let mut g = self.data.write().unwrap();
        let found = g.alerts.iter_mut().find(|a| a.id == id)?;
        found.enabled = enabled;
        let out = found.clone();
        self.persist(&g);
        Some(out)
    }

    pub fn record_alert_triggered(&self, id: &str, timestamp: i64) {
        let mut g = self.data.write().unwrap();
        if let Some(found) = g.alerts.iter_mut().find(|a| a.id == id) {
            found.triggered_count += 1;
            found.last_triggered_at = Some(timestamp);
            self.persist(&g);
        }
    }

    pub fn delete_alert(&self, id: &str) -> bool {
        let mut g = self.data.write().unwrap();
        let before = g.alerts.len();
        g.alerts.retain(|a| a.id != id);
        let changed = g.alerts.len() != before;
        if changed {
            self.persist(&g);
        }
        changed
    }

    pub fn get_destinations(&self) -> Vec<AlertDestination> {
        self.data.read().unwrap().destinations.clone()
    }

    pub fn add_destination(
        &self,
        name: String,
        kind: DestinationKind,
        url: String,
        enabled: bool,
    ) -> AlertDestination {
        let mut g = self.data.write().unwrap();
        let created = AlertDestination {
            id: format!("dest-{}", random_hex(4)),
            name,
            kind,
            url,
            enabled,
            created_at: Utc::now().to_rfc3339(),
        };
        g.destinations.push(created.clone());
        self.persist(&g);
        created
    }

    pub fn delete_destination(&self, id: &str) -> bool {
        let mut g = self.data.write().unwrap();
        let before = g.destinations.len();
        g.destinations.retain(|d| d.id != id);
        let changed = g.destinations.len() != before;
        if changed {
            self.persist(&g);
        }
        changed
    }

    pub fn get_prune_schedule(&self) -> PruneScheduleConfig {
        self.data.read().unwrap().prune_schedule.clone()
    }

    pub fn update_prune_schedule(
        &self,
        enabled: Option<bool>,
        cadence: Option<ScheduleCadence>,
        hour: Option<u32>,
        include_dangling_images: Option<bool>,
        include_stopped_containers: Option<bool>,
        include_build_cache: Option<bool>,
        last_run_at: Option<i64>,
        last_reclaimed_bytes: Option<u64>,
    ) -> PruneScheduleConfig {
        let mut g = self.data.write().unwrap();
        if let Some(v) = enabled {
            g.prune_schedule.enabled = v;
        }
        if let Some(v) = cadence {
            g.prune_schedule.cadence = v;
        }
        if let Some(v) = hour {
            g.prune_schedule.hour = v.min(23);
        }
        if let Some(v) = include_dangling_images {
            g.prune_schedule.include_dangling_images = v;
        }
        if let Some(v) = include_stopped_containers {
            g.prune_schedule.include_stopped_containers = v;
        }
        if let Some(v) = include_build_cache {
            g.prune_schedule.include_build_cache = v;
        }
        if let Some(v) = last_run_at {
            g.prune_schedule.last_run_at = Some(v);
        }
        if let Some(v) = last_reclaimed_bytes {
            g.prune_schedule.last_reclaimed_bytes = Some(v);
        }
        let out = g.prune_schedule.clone();
        self.persist(&g);
        out
    }

    pub fn get_update_schedule(&self) -> UpdateScheduleConfig {
        self.data.read().unwrap().update_schedule.clone()
    }

    pub fn update_update_schedule(
        &self,
        enabled: Option<bool>,
        cadence: Option<ScheduleCadence>,
        hour: Option<u32>,
        scope: Option<UpdateScope>,
        last_run_at: Option<i64>,
        last_updated_count: Option<u64>,
    ) -> UpdateScheduleConfig {
        let mut g = self.data.write().unwrap();
        if let Some(v) = enabled {
            g.update_schedule.enabled = v;
        }
        if let Some(v) = cadence {
            g.update_schedule.cadence = v;
        }
        if let Some(v) = hour {
            g.update_schedule.hour = v.min(23);
        }
        if let Some(v) = scope {
            g.update_schedule.scope = v;
        }
        if let Some(v) = last_run_at {
            g.update_schedule.last_run_at = Some(v);
        }
        if let Some(v) = last_updated_count {
            g.update_schedule.last_updated_count = Some(v);
        }
        let out = g.update_schedule.clone();
        self.persist(&g);
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn persists_password_hashing_hmac_tokens_and_default_alerts() {
        let tmp = std::env::temp_dir().join(format!("wrenchler-rs-test-{}.json", random_hex(4)));
        {
            let store = ConfigStore::new(Some(tmp.clone()));
            assert_eq!(store.get_alerts().len(), 11);
            store
                .update_security(Some(true), Some("ops".into()), Some("secret-123".into()), None, None)
                .unwrap();
            assert!(store.verify_credentials("ops", "secret-123"));
            assert!(!store.verify_credentials("ops", "wrong"));

            let tok = store.sign_session_token("ops");
            assert_eq!(store.verify_session_token(&tok).as_deref(), Some("ops"));
            assert_eq!(store.verify_session_token(&format!("{tok}tamper")), None);

            // Verify Node.js crypto.scryptSync hash compatibility
            let node_hash = "00112233445566778899aabbccddeeff:97eeac08d7a690acc3ca893c42f8438e23ceaf8717621c697f641b8274a5bb48664ff5c1fa820d7587be0486ff2bcd9224c1bbb3e77b29d6d1edd1fab749a9c9";
            assert!(verify_password_hash("secret-123", node_hash));
            assert!(!verify_password_hash("wrong", node_hash));
        }
        let _ = fs::remove_file(&tmp);
    }
}
