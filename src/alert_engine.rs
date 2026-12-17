use bollard::models::EventMessage;
use bollard::system::EventsOptions;
use chrono::{DateTime, Utc};
use futures_util::StreamExt;
use reqwest::Client;
use std::collections::HashMap;
use std::sync::{Arc, RwLock};
use std::time::Duration;

use crate::config_store::ConfigStore;
use crate::device_monitor::DeviceMonitor;
use crate::docker_service::DockerService;
use crate::types::{
    AlertDestination, AlertKind, AlertRule, AlertTriggerEvent, ContainerState, DestinationKind,
    LogEntry, LogLevel,
};

const HISTORY_LIMIT: usize = 100;

fn matches_container_filter(filter: &str, container_name: &str) -> bool {
    let f = filter.trim();
    if f.is_empty() || f == "*" {
        return true;
    }
    container_name
        .to_ascii_lowercase()
        .contains(&f.to_ascii_lowercase())
}

fn random_id(prefix: &str) -> String {
    let n: u32 = rand::random();
    format!("{prefix}-{n:08x}")
}

pub struct AlertEngine {
    config: Arc<ConfigStore>,
    docker_service: Arc<DockerService>,
    device_monitor: Arc<DeviceMonitor>,
    http: Client,
    events: RwLock<Vec<AlertTriggerEvent>>,
    unread_count: RwLock<usize>,
    last_fired_map: RwLock<HashMap<String, i64>>,
    started_at_ms: i64,
}

impl AlertEngine {
    pub fn new(
        config: Arc<ConfigStore>,
        docker_service: Arc<DockerService>,
        device_monitor: Arc<DeviceMonitor>,
    ) -> Arc<Self> {
        let http = Client::builder()
            .timeout(Duration::from_secs(5))
            .build()
            .unwrap_or_else(|_| Client::new());

        let engine = Arc::new(Self {
            config,
            docker_service,
            device_monitor,
            http,
            events: RwLock::new(Vec::new()),
            unread_count: RwLock::new(0),
            last_fired_map: RwLock::new(HashMap::new()),
            started_at_ms: Utc::now().timestamp_millis(),
        });

        let ev_clone = Arc::clone(&engine);
        tokio::spawn(async move {
            ev_clone.run_docker_event_loop().await;
        });

        let met_clone = Arc::clone(&engine);
        tokio::spawn(async move {
            let mut ticker = tokio::time::interval(Duration::from_secs(15));
            loop {
                ticker.tick().await;
                met_clone.evaluate_metrics().await;
            }
        });

        engine
    }

    pub fn get_history(&self) -> (Vec<AlertTriggerEvent>, usize) {
        (
            self.events.read().unwrap().clone(),
            *self.unread_count.read().unwrap(),
        )
    }

    pub fn mark_read(&self) {
        *self.unread_count.write().unwrap() = 0;
    }

    async fn dispatch_destination(&self, dest: &AlertDestination, event: &AlertTriggerEvent) {
        if !dest.enabled || dest.url.is_empty() {
            return;
        }
        let text = format!(
            "[Wrenchler Alert] {} — {}: {}",
            event.rule_name, event.container_name, event.summary
        );
        let req = match dest.kind {
            DestinationKind::Discord => self
                .http
                .post(&dest.url)
                .json(&serde_json::json!({ "content": text })),
            DestinationKind::Slack => self
                .http
                .post(&dest.url)
                .json(&serde_json::json!({ "text": text })),
            DestinationKind::Ntfy => self
                .http
                .post(&dest.url)
                .header("Title", format!("Wrenchler: {}", event.rule_name))
                .body(format!("{}: {}", event.container_name, event.summary)),
            DestinationKind::Webhook => self.http.post(&dest.url).json(event),
        };
        let _ = req.send().await;
    }

    pub async fn test_destination(&self, dest: &AlertDestination) -> Result<(), String> {
        let mut active_dest = dest.clone();
        active_dest.enabled = true;
        let sample = AlertTriggerEvent {
            id: random_id("test"),
            rule_id: "test".into(),
            rule_name: "Test Notification".into(),
            container_name: "wrenchler".into(),
            summary: "Test alert delivery from Wrenchler local instance.".into(),
            timestamp: Utc::now().timestamp_millis(),
        };
        self.dispatch_destination(&active_dest, &sample).await;
        Ok(())
    }

    async fn fire_rule(&self, rule: &AlertRule, container_name: &str, summary: String) {
        if !rule.enabled || !matches_container_filter(&rule.container_filter, container_name) {
            return;
        }
        let key = format!("{}::{container_name}", rule.id);
        let now = Utc::now().timestamp_millis();
        {
            let mut lfm = self.last_fired_map.write().unwrap();
            let last = lfm.get(&key).copied().unwrap_or(0);
            if now - last < (rule.cooldown_seconds as i64) * 1000 {
                return;
            }
            lfm.insert(key, now);
        }

        self.config.record_alert_triggered(&rule.id, now);
        let record = AlertTriggerEvent {
            id: random_id("evt"),
            rule_id: rule.id.clone(),
            rule_name: rule.name.clone(),
            container_name: container_name.to_string(),
            summary,
            timestamp: now,
        };

        {
            let mut evs = self.events.write().unwrap();
            evs.insert(0, record.clone());
            evs.truncate(HISTORY_LIMIT);
        }
        *self.unread_count.write().unwrap() += 1;

        let dests = self.config.get_destinations();
        let futs = dests.iter().map(|d| self.dispatch_destination(d, &record));
        futures_util::future::join_all(futs).await;
    }

    async fn run_docker_event_loop(&self) {
        if !self.docker_service.is_connected().await {
            return;
        }
        let mut filters = HashMap::new();
        filters.insert("type".to_string(), vec!["container".to_string()]);
        let mut stream = self.docker_service.client().events(Some(EventsOptions {
            filters,
            ..Default::default()
        }));

        while let Some(item) = stream.next().await {
            if let Ok(ev) = item {
                self.handle_docker_event(ev).await;
            }
        }
    }

    async fn handle_docker_event(&self, ev: EventMessage) {
        let action = ev
            .action
            .as_deref()
            .unwrap_or("")
            .to_ascii_lowercase();
        let attrs = ev
            .actor
            .and_then(|a| a.attributes)
            .unwrap_or_default();
        let name = attrs
            .get("name")
            .cloned()
            .unwrap_or_else(|| "container".into());

        let rules: Vec<AlertRule> = self
            .config
            .get_alerts()
            .into_iter()
            .filter(|r| r.enabled && r.kind == AlertKind::Event)
            .collect();

        for rule in rules {
            if action == "oom" && rule.expression.contains("\"oom\"") {
                self.fire_rule(&rule, &name, "Out of memory (OOM) kill detected".into())
                    .await;
            } else if action.starts_with("health_status")
                && attrs.get("healthStatus").map(String::as_str) == Some("unhealthy")
                && rule.expression.contains("unhealthy")
            {
                self.fire_rule(
                    &rule,
                    &name,
                    "Container health check reported unhealthy".into(),
                )
                .await;
            } else if action == "die" && rule.expression.contains("exitCode") {
                let code = attrs
                    .get("exitCode")
                    .and_then(|s| s.parse::<i32>().ok())
                    .unwrap_or(0);
                if code != 0 && code != 130 && code != 143 {
                    self.fire_rule(
                        &rule,
                        &name,
                        format!("Container exited with status code {code}"),
                    )
                    .await;
                }
            } else if action == "restart" && rule.expression.contains("\"restart\"") {
                self.fire_rule(&rule, &name, "Container restarted".into())
                    .await;
            }
        }
    }

    pub async fn notify_container_updated(&self, container_name: &str, image: &str) {
        let rules: Vec<AlertRule> = self
            .config
            .get_alerts()
            .into_iter()
            .filter(|r| r.enabled && r.kind == AlertKind::Event)
            .collect();
        for rule in rules {
            if rule.expression.contains("\"update\"") {
                self.fire_rule(&rule, container_name, format!("Updated image to {image}"))
                    .await;
            }
        }
    }

    pub async fn evaluate_log_entry(&self, entry: &LogEntry) {
        if let Ok(dt) = DateTime::parse_from_rfc3339(&entry.timestamp) {
            if dt.timestamp_millis() < self.started_at_ms - 10_000 {
                return;
            }
        }
        let rules: Vec<AlertRule> = self
            .config
            .get_alerts()
            .into_iter()
            .filter(|r| r.enabled && r.kind == AlertKind::Log)
            .collect();
        for rule in rules {
            let expr = rule.expression.to_ascii_lowercase();
            let snippet: String = entry.message.chars().take(140).collect();
            if expr.contains("level == \"error\"") && entry.level == LogLevel::Error {
                self.fire_rule(&rule, &entry.container_name, snippet).await;
            } else if expr.contains("level == \"fatal\"") && entry.level == LogLevel::Fatal {
                self.fire_rule(&rule, &entry.container_name, snippet).await;
            }
        }
    }

    async fn evaluate_metrics(&self) {
        let rules: Vec<AlertRule> = self
            .config
            .get_alerts()
            .into_iter()
            .filter(|r| r.enabled && r.kind == AlertKind::Metric)
            .collect();
        if rules.is_empty() {
            return;
        }

        let (_, containers) = self.docker_service.list_containers().await;
        let telemetry = self.device_monitor.get_latest();

        for rule in rules {
            let expr = rule.expression.trim().to_ascii_lowercase();
            if let Some(val) = parse_threshold(&expr, "cpu >") {
                for c in &containers {
                    if c.state == ContainerState::Running && c.stats.cpu_percent > val {
                        self.fire_rule(
                            &rule,
                            &c.name,
                            format!("CPU usage {:.1}% (> {}%)", c.stats.cpu_percent, val),
                        )
                        .await;
                    }
                }
            }
            if let Some(val) = parse_threshold(&expr, "memory >") {
                for c in &containers {
                    if c.state == ContainerState::Running && c.stats.memory_percent > val {
                        self.fire_rule(
                            &rule,
                            &c.name,
                            format!("Memory usage {:.1}% (> {}%)", c.stats.memory_percent, val),
                        )
                        .await;
                    }
                }
            }
            if let Some(disk) = telemetry.disks.first() {
                if let Some(val) = parse_threshold(&expr, "diskpercent >") {
                    if disk.used_percent > val {
                        self.fire_rule(
                            &rule,
                            &telemetry.host.hostname,
                            format!("Disk {} usage {}% (> {}%)", disk.mount, disk.used_percent, val),
                        )
                        .await;
                    }
                }
                if let Some(val) = parse_threshold(&expr, "diskfreegb <") {
                    let free_gb = (disk.total_bytes.saturating_sub(disk.used_bytes) as f64)
                        / (1024.0 * 1024.0 * 1024.0);
                    if free_gb < val {
                        self.fire_rule(
                            &rule,
                            &telemetry.host.hostname,
                            format!(
                                "Disk {} free space {:.2} GB (< {} GB)",
                                disk.mount, free_gb, val
                            ),
                        )
                        .await;
                    }
                }
            }
        }
    }
}

fn parse_threshold(expr: &str, prefix: &str) -> Option<f64> {
    let cleaned = expr.replace(' ', "");
    let p_clean = prefix.replace(' ', "");
    cleaned.strip_prefix(&p_clean)?.parse::<f64>().ok()
}
