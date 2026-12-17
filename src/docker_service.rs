use bollard::container::{
    AttachContainerOptions, AttachContainerResults, InspectContainerOptions, ListContainersOptions,
    LogOutput, LogsOptions, MemoryStatsStats, PruneContainersOptions, RestartContainerOptions,
    StartContainerOptions, StatsOptions, StopContainerOptions,
};
use bollard::exec::{CreateExecOptions, ResizeExecOptions, StartExecOptions, StartExecResults};
use bollard::image::PruneImagesOptions;
use bollard::network::ListNetworksOptions;
use bollard::volume::PruneVolumesOptions;
use bollard::{Docker, API_DEFAULT_VERSION};
use chrono::Utc;
use futures_util::StreamExt;
use reqwest::Client;
use serde::Deserialize;
use std::collections::HashMap;
use std::pin::Pin;
use std::sync::RwLock;
use std::time::Duration;
use tokio::io::AsyncWrite;
use url::Url;

use crate::disk_report::{build_disk_usage_report, empty_disk_usage_report};
use crate::image_updater::{check_image_update, update_container_in_place};
use crate::log_parser::parse_raw_log_line;
use crate::network_mapper::build_network_map_graph;
use crate::types::{
    ContainerDetail, ContainerMount, ContainerNetworkAttachment, ContainerPort, ContainerState,
    ContainerStats, ContainerSummary, ContainerUpdateInfo, DockerDiskUsageReport,
    DockerNetworkInfo, LogEntry, LogStream, NetworkMapGraph,
};

const UPDATE_CACHE_TTL_MS: i64 = 180_000;

#[derive(Clone)]
struct CachedSample {
    rx_bytes: u64,
    tx_bytes: u64,
    block_read_bytes: u64,
    block_write_bytes: u64,
    timestamp_ms: i64,
}

#[derive(Clone)]
pub struct PtyResizer {
    exec_id: Option<String>,
    container_id: String,
    docker: Docker,
    is_tty: bool,
}

impl PtyResizer {
    pub async fn resize(&self, cols: u16, rows: u16) {
        if let Some(ref eid) = self.exec_id {
            let _ = self
                .docker
                .resize_exec(
                    eid,
                    ResizeExecOptions {
                        width: cols,
                        height: rows,
                    },
                )
                .await;
        } else if self.is_tty {
            let _ = self
                .docker
                .resize_container_tty(
                    &self.container_id,
                    bollard::container::ResizeContainerTtyOptions {
                        width: cols,
                        height: rows,
                    },
                )
                .await;
        }
    }
}

pub struct PtySession {
    pub output: Pin<Box<dyn futures_util::Stream<Item = Result<LogOutput, bollard::errors::Error>> + Send>>,
    pub input: Pin<Box<dyn AsyncWrite + Send>>,
    pub resizer: PtyResizer,
}

fn normalize_state(raw: Option<&str>) -> ContainerState {
    match raw.unwrap_or("created").to_ascii_lowercase().as_str() {
        "running" => ContainerState::Running,
        "paused" => ContainerState::Paused,
        "exited" => ContainerState::Exited,
        "restarting" => ContainerState::Restarting,
        "dead" => ContainerState::Dead,
        _ => ContainerState::Created,
    }
}

fn parse_health_from_status(status: &str) -> String {
    if status.contains("(healthy)") {
        "healthy".into()
    } else if status.contains("(unhealthy)") {
        "unhealthy".into()
    } else if status.contains("(starting)") {
        "starting".into()
    } else {
        "none".into()
    }
}

pub struct DockerService {
    docker: Docker,
    http: Client,
    endpoint_url: Option<String>,
    docker_available: RwLock<bool>,
    last_probe_ms: RwLock<i64>,
    cached_version: RwLock<Option<String>>,
    stats_cache: RwLock<HashMap<String, ContainerStats>>,
    sample_cache: RwLock<HashMap<String, CachedSample>>,
    update_cache: RwLock<HashMap<String, ContainerUpdateInfo>>,
}

impl DockerService {
    pub fn connect_local() -> Self {
        let docker = Docker::connect_with_local_defaults().unwrap_or_else(|_| {
            Docker::connect_with_http_defaults().expect("default http docker client")
        });
        Self::with_client(docker, None)
    }

    pub fn connect_tcp(endpoint: &str) -> Self {
        let normalized = if let Some(rest) = endpoint.strip_prefix("tcp://") {
            format!("http://{rest}")
        } else if endpoint.contains("://") {
            endpoint.to_string()
        } else {
            format!("http://{endpoint}")
        };
        let docker =
            Docker::connect_with_http(&normalized, 120, API_DEFAULT_VERSION).unwrap_or_else(|_| {
                Docker::connect_with_http_defaults().expect("fallback docker client")
            });
        Self::with_client(docker, Some(normalized))
    }

    fn with_client(docker: Docker, endpoint_url: Option<String>) -> Self {
        let http = Client::builder()
            .user_agent("Wrenchler/1.0-beta")
            .build()
            .unwrap_or_else(|_| Client::new());
        Self {
            docker,
            http,
            endpoint_url,
            docker_available: RwLock::new(false),
            last_probe_ms: RwLock::new(0),
            cached_version: RwLock::new(None),
            stats_cache: RwLock::new(HashMap::new()),
            sample_cache: RwLock::new(HashMap::new()),
            update_cache: RwLock::new(HashMap::new()),
        }
    }

    pub fn client(&self) -> &Docker {
        &self.docker
    }

    pub async fn probe_docker(&self) -> bool {
        let now = Utc::now().timestamp_millis();
        {
            let last = *self.last_probe_ms.read().unwrap();
            if now - last < 4000 {
                return *self.docker_available.read().unwrap();
            }
        }
        *self.last_probe_ms.write().unwrap() = now;

        let ok = tokio::time::timeout(Duration::from_millis(1200), self.docker.ping())
            .await
            .map(|r| r.is_ok())
            .unwrap_or(false);
        *self.docker_available.write().unwrap() = ok;
        ok
    }

    pub async fn is_connected(&self) -> bool {
        self.probe_docker().await
    }

    pub async fn get_docker_version(&self) -> Option<String> {
        if !self.probe_docker().await {
            return None;
        }
        if let Some(cached) = self.cached_version.read().unwrap().clone() {
            return Some(cached);
        }
        if let Ok(Ok(ver)) =
            tokio::time::timeout(Duration::from_millis(1500), self.docker.version()).await
        {
            if let Some(v) = ver.version {
                *self.cached_version.write().unwrap() = Some(v.clone());
                return Some(v);
            }
        }
        None
    }

    async fn fetch_container_stats(&self, id: &str, state: ContainerState) -> ContainerStats {
        if state != ContainerState::Running {
            return ContainerStats {
                timestamp: Utc::now().timestamp_millis(),
                ..Default::default()
            };
        }

        let fut = async {
            let mut stream = self.docker.stats(
                id,
                Some(StatsOptions {
                    stream: false,
                    one_shot: false,
                }),
            );
            stream.next().await
        };

        let raw = match tokio::time::timeout(Duration::from_millis(2500), fut).await {
            Ok(Some(Ok(s))) => s,
            _ => {
                return self
                    .stats_cache
                    .read()
                    .unwrap()
                    .get(id)
                    .cloned()
                    .unwrap_or(ContainerStats {
                        timestamp: Utc::now().timestamp_millis(),
                        ..Default::default()
                    });
            }
        };

        let cpu_total = raw.cpu_stats.cpu_usage.total_usage;
        let precpu_total = raw.precpu_stats.cpu_usage.total_usage;
        let cpu_delta = cpu_total.saturating_sub(precpu_total) as f64;
        let sys_cur = raw.cpu_stats.system_cpu_usage.unwrap_or(0);
        let sys_prev = raw.precpu_stats.system_cpu_usage.unwrap_or(0);
        let sys_delta = sys_cur.saturating_sub(sys_prev) as f64;
        let online_cpus = raw
            .cpu_stats
            .online_cpus
            .or_else(|| {
                raw.cpu_stats
                    .cpu_usage
                    .percpu_usage
                    .as_ref()
                    .map(|v| v.len() as u64)
            })
            .unwrap_or(1)
            .max(1) as f64;

        let cpu_percent = if sys_delta > 0.0 && cpu_delta > 0.0 {
            (((cpu_delta / sys_delta) * online_cpus * 100.0) * 10.0).round() / 10.0
        } else {
            0.0
        };

        let cache_mem = match raw.memory_stats.stats {
            Some(MemoryStatsStats::V1(v1)) => {
                if v1.inactive_file > 0 {
                    v1.inactive_file
                } else {
                    v1.cache
                }
            }
            Some(MemoryStatsStats::V2(v2)) => v2.inactive_file,
            None => 0,
        };
        let mem_used = raw.memory_stats.usage.unwrap_or(0).saturating_sub(cache_mem);
        let mem_limit = raw.memory_stats.limit.unwrap_or(0);
        let mem_percent = if mem_limit > 0 {
            (((mem_used as f64 / mem_limit as f64) * 100.0) * 10.0).round() / 10.0
        } else {
            0.0
        };

        let mut rx_bytes = 0u64;
        let mut tx_bytes = 0u64;
        if let Some(nets) = &raw.networks {
            for iface in nets.values() {
                rx_bytes = rx_bytes.saturating_add(iface.rx_bytes);
                tx_bytes = tx_bytes.saturating_add(iface.tx_bytes);
            }
        } else if let Some(net) = &raw.network {
            rx_bytes = net.rx_bytes;
            tx_bytes = net.tx_bytes;
        }

        let mut block_read_bytes = 0u64;
        let mut block_write_bytes = 0u64;
        if let Some(entries) = &raw.blkio_stats.io_service_bytes_recursive {
            for entry in entries {
                match entry.op.to_ascii_lowercase().as_str() {
                    "read" => block_read_bytes = block_read_bytes.saturating_add(entry.value),
                    "write" => block_write_bytes = block_write_bytes.saturating_add(entry.value),
                    _ => {}
                }
            }
        }

        let now = Utc::now().timestamp_millis();
        let (net_rx_rate_bps, net_tx_rate_bps, block_read_rate_bps, block_write_rate_bps) = {
            let mut sc = self.sample_cache.write().unwrap();
            let rates = match sc.get(id) {
                Some(prev) if now > prev.timestamp_ms => {
                    let dt = (now - prev.timestamp_ms) as f64 / 1000.0;
                    (
                        (rx_bytes.saturating_sub(prev.rx_bytes) as f64 / dt).round() as u64,
                        (tx_bytes.saturating_sub(prev.tx_bytes) as f64 / dt).round() as u64,
                        (block_read_bytes.saturating_sub(prev.block_read_bytes) as f64 / dt).round()
                            as u64,
                        (block_write_bytes.saturating_sub(prev.block_write_bytes) as f64 / dt)
                            .round() as u64,
                    )
                }
                _ => (0, 0, 0, 0),
            };
            sc.insert(
                id.to_string(),
                CachedSample {
                    rx_bytes,
                    tx_bytes,
                    block_read_bytes,
                    block_write_bytes,
                    timestamp_ms: now,
                },
            );
            rates
        };

        let stats = ContainerStats {
            cpu_percent,
            memory_usage_bytes: mem_used,
            memory_limit_bytes: mem_limit,
            memory_percent: mem_percent,
            net_rx_bytes: rx_bytes,
            net_tx_bytes: tx_bytes,
            net_rx_rate_bps,
            net_tx_rate_bps,
            block_read_bytes,
            block_write_bytes,
            block_read_rate_bps: Some(block_read_rate_bps),
            block_write_rate_bps: Some(block_write_rate_bps),
            pids: raw.pids_stats.current.unwrap_or(0),
            timestamp: now,
        };
        self.stats_cache
            .write()
            .unwrap()
            .insert(id.to_string(), stats.clone());
        stats
    }

    pub async fn list_containers(&self) -> (bool, Vec<ContainerSummary>) {
        if !self.probe_docker().await {
            return (false, vec![]);
        }
        let Ok(list) = self
            .docker
            .list_containers(Some(ListContainersOptions::<String> {
                all: true,
                size: true,
                ..Default::default()
            }))
            .await
        else {
            return (false, vec![]);
        };

        let futs = list.into_iter().map(|c| async move {
            let id = c.id.clone().unwrap_or_default();
            let short_id: String = id.chars().take(12).collect();
            let state = normalize_state(c.state.as_deref());
            let stats = self.fetch_container_stats(&id, state).await;
            let name = c
                .names
                .as_deref()
                .and_then(|v| v.first())
                .map(|s| s.trim_start_matches('/').to_string())
                .unwrap_or_else(|| short_id.clone());
            let status_str = c.status.clone().unwrap_or_default();
            let health = parse_health_from_status(&status_str);

            let ports = c
                .ports
                .unwrap_or_default()
                .into_iter()
                .map(|p| ContainerPort {
                    ip: p.ip,
                    private_port: p.private_port,
                    public_port: p.public_port,
                    proto: p
                        .typ
                        .map(|t| t.to_string())
                        .unwrap_or_else(|| "tcp".into()),
                })
                .collect();

            let networks = c
                .network_settings
                .and_then(|ns| ns.networks)
                .map(|m| m.keys().cloned().collect())
                .unwrap_or_default();

            let labels = c.labels.unwrap_or_default();
            let stack = labels.get("com.docker.compose.project").cloned();
            let service = labels.get("com.docker.compose.service").cloned();
            let has_named_volume = c.mounts.unwrap_or_default().into_iter().any(|m| {
                m.typ
                    .map(|t| t.to_string().eq_ignore_ascii_case("volume"))
                    .unwrap_or(false)
            });

            ContainerSummary {
                id,
                short_id,
                name,
                image: c.image.unwrap_or_default(),
                state,
                status: status_str,
                health: Some(health),
                created: c.created.unwrap_or(0),
                started_at: None,
                restart_count: 0,
                stack,
                service,
                has_named_volume: Some(has_named_volume),
                disk_rw_bytes: c.size_rw.map(|v| v.max(0) as u64),
                disk_root_fs_bytes: c.size_root_fs.map(|v| v.max(0) as u64),
                ports,
                networks,
                stats,
            }
        });

        let containers = futures_util::future::join_all(futs).await;
        (true, containers)
    }

    pub async fn get_container_detail(
        &self,
        id: &str,
        include_stats: bool,
    ) -> (bool, Option<ContainerDetail>) {
        if !self.probe_docker().await {
            return (false, None);
        }

        let Ok(inspected) = self
            .docker
            .inspect_container(id, None::<InspectContainerOptions>)
            .await
        else {
            return (true, None);
        };

        let cid = inspected.id.clone().unwrap_or_else(|| id.to_string());
        let short_id: String = cid.chars().take(12).collect();
        let state_str = inspected
            .state
            .as_ref()
            .and_then(|s| s.status.as_ref())
            .map(|s| s.to_string())
            .unwrap_or_else(|| "unknown".into());
        let state = normalize_state(Some(&state_str));

        let stats = if include_stats {
            self.fetch_container_stats(&cid, state).await
        } else {
            self.stats_cache
                .read()
                .unwrap()
                .get(&cid)
                .cloned()
                .unwrap_or(ContainerStats {
                    timestamp: Utc::now().timestamp_millis(),
                    ..Default::default()
                })
        };

        let mut ports = Vec::new();
        if let Some(port_map) = inspected.network_settings.as_ref().and_then(|n| n.ports.as_ref()) {
            for (port_key, bindings_opt) in port_map {
                let (priv_str, proto) = port_key.split_once('/').unwrap_or((port_key, "tcp"));
                let private_port = priv_str.parse::<u16>().unwrap_or(0);
                if let Some(bindings) = bindings_opt.as_ref().filter(|b| !b.is_empty()) {
                    for b in bindings {
                        ports.push(ContainerPort {
                            ip: Some(
                                b.host_ip
                                    .as_deref()
                                    .filter(|s| !s.is_empty())
                                    .unwrap_or("0.0.0.0")
                                    .to_string(),
                            ),
                            private_port,
                            public_port: b
                                .host_port
                                .as_deref()
                                .and_then(|s| s.parse::<u16>().ok()),
                            proto: proto.to_string(),
                        });
                    }
                } else {
                    ports.push(ContainerPort {
                        ip: None,
                        private_port,
                        public_port: None,
                        proto: proto.to_string(),
                    });
                }
            }
        }

        let mut network_details = Vec::new();
        if let Some(nets) = inspected.network_settings.and_then(|n| n.networks) {
            for (net_name, cfg) in nets {
                network_details.push(ContainerNetworkAttachment {
                    network_id: cfg.network_id.unwrap_or_else(|| net_name.clone()),
                    network_name: net_name,
                    ip_address: cfg.ip_address.unwrap_or_default(),
                    gateway: cfg.gateway.unwrap_or_default(),
                    mac_address: cfg.mac_address.unwrap_or_default(),
                    aliases: cfg.aliases.unwrap_or_default(),
                });
            }
        }

        let mounts: Vec<ContainerMount> = inspected
            .mounts
            .unwrap_or_default()
            .into_iter()
            .map(|m| ContainerMount {
                mount_type: m
                    .typ
                    .map(|t| t.to_string())
                    .unwrap_or_else(|| "bind".into()),
                source: m.source.unwrap_or_default(),
                destination: m.destination.unwrap_or_default(),
                mode: m.mode.unwrap_or_default(),
                rw: m.rw.unwrap_or(false),
            })
            .collect();

        let has_named_volume = mounts.iter().any(|m| m.mount_type == "volume");
        let cfg = inspected.config.unwrap_or_default();
        let labels = cfg.labels.unwrap_or_default();
        let stack = labels.get("com.docker.compose.project").cloned();
        let service = labels.get("com.docker.compose.service").cloned();

        let created_unix = inspected
            .created
            .as_deref()
            .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
            .map(|dt| dt.timestamp())
            .unwrap_or(0);

        let health = inspected
            .state
            .as_ref()
            .and_then(|s| s.health.as_ref())
            .and_then(|h| h.status.as_ref())
            .map(|st| st.to_string().to_ascii_lowercase())
            .unwrap_or_else(|| "none".into());

        let started_at = inspected.state.and_then(|s| s.started_at);

        let detail = ContainerDetail {
            summary: ContainerSummary {
                id: cid,
                short_id,
                name: inspected
                    .name
                    .unwrap_or_default()
                    .trim_start_matches('/')
                    .to_string(),
                image: cfg.image.unwrap_or_default(),
                state,
                status: state_str,
                health: Some(health),
                created: created_unix,
                started_at,
                restart_count: inspected.restart_count.unwrap_or(0),
                stack,
                service,
                has_named_volume: Some(has_named_volume),
                disk_rw_bytes: None,
                disk_root_fs_bytes: None,
                ports,
                networks: network_details
                    .iter()
                    .map(|n| n.network_name.clone())
                    .collect(),
                stats,
            },
            command: cfg.cmd.unwrap_or_default().join(" "),
            entrypoint: cfg.entrypoint.unwrap_or_default(),
            env: cfg.env.unwrap_or_default(),
            labels,
            mounts,
            network_details,
        };

        (true, Some(detail))
    }

    pub async fn perform_action(
        &self,
        id: &str,
        action: &str,
    ) -> Result<(bool, Option<ContainerDetail>), String> {
        if !self.probe_docker().await {
            return Err("Docker daemon is not connected".into());
        }
        match action {
            "start" => self
                .docker
                .start_container(id, None::<StartContainerOptions<String>>)
                .await
                .map_err(|e| e.to_string())?,
            "stop" => self
                .docker
                .stop_container(id, Some(StopContainerOptions { t: 10 }))
                .await
                .map_err(|e| e.to_string())?,
            "restart" => self
                .docker
                .restart_container(id, Some(RestartContainerOptions { t: 10 }))
                .await
                .map_err(|e| e.to_string())?,
            _ => return Err("Unsupported action".into()),
        }
        Ok(self.get_container_detail(id, true).await)
    }

    pub async fn exec_command(&self, id: &str, command: &str) -> Result<(String, i64), String> {
        if !self.probe_docker().await {
            return Err("Docker daemon is not connected".into());
        }
        let created = self
            .docker
            .create_exec(
                id,
                CreateExecOptions {
                    cmd: Some(vec!["sh", "-c", command]),
                    attach_stdout: Some(true),
                    attach_stderr: Some(true),
                    ..Default::default()
                },
            )
            .await
            .map_err(|e| e.to_string())?;

        let mut output_str = String::new();
        if let StartExecResults::Attached { mut output, .. } = self
            .docker
            .start_exec(
                &created.id,
                Some(StartExecOptions {
                    detach: false,
                    ..Default::default()
                }),
            )
            .await
            .map_err(|e| e.to_string())?
        {
            while let Some(item) = output.next().await {
                if let Ok(chunk) = item {
                    let bytes = match chunk {
                        LogOutput::StdOut { message }
                        | LogOutput::StdErr { message }
                        | LogOutput::Console { message }
                        | LogOutput::StdIn { message } => message,
                    };
                    output_str.push_str(&String::from_utf8_lossy(&bytes));
                }
            }
        }

        let inspect = self
            .docker
            .inspect_exec(&created.id)
            .await
            .map_err(|e| e.to_string())?;
        Ok((output_str, inspect.exit_code.unwrap_or(0)))
    }

    pub async fn get_logs_range(
        &self,
        container_id: &str,
        since: Option<i64>,
        until: Option<i64>,
        tail: Option<usize>,
    ) -> Vec<LogEntry> {
        if !self.probe_docker().await {
            return vec![];
        }
        let name = self
            .docker
            .inspect_container(container_id, None)
            .await
            .ok()
            .and_then(|i| i.name)
            .map(|s| s.trim_start_matches('/').to_string())
            .unwrap_or_else(|| container_id.chars().take(12).collect());

        let tail_val = tail.unwrap_or(if since.is_some() { 2000 } else { 300 }).to_string();
        let mut stream = self.docker.logs(
            container_id,
            Some(LogsOptions::<String> {
                follow: false,
                stdout: true,
                stderr: true,
                timestamps: true,
                since: since.unwrap_or(0),
                until: until.unwrap_or(0),
                tail: tail_val,
            }),
        );

        let mut entries = Vec::new();
        while let Some(item) = stream.next().await {
            if let Ok(chunk) = item {
                let (log_stream, bytes) = match chunk {
                    LogOutput::StdErr { message } => (LogStream::Stderr, message),
                    LogOutput::StdOut { message }
                    | LogOutput::Console { message }
                    | LogOutput::StdIn { message } => (LogStream::Stdout, message),
                };
                let text = String::from_utf8_lossy(&bytes);
                for line in text.lines() {
                    if !line.trim().is_empty() {
                        entries.push(parse_raw_log_line(container_id, &name, line, log_stream));
                    }
                }
            }
        }
        entries
    }

    pub async fn get_recent_logs_multi(
        &self,
        container_ids: &[String],
        tail_per_container: usize,
    ) -> Vec<LogEntry> {
        let futs = container_ids
            .iter()
            .map(|id| self.get_logs_range(id, None, None, Some(tail_per_container)));
        let batches = futures_util::future::join_all(futs).await;
        let mut merged: Vec<LogEntry> = batches.into_iter().flatten().collect();
        merged.sort_by(|a, b| a.timestamp.cmp(&b.timestamp));
        merged
    }

    pub async fn open_pty_session(
        &self,
        container_id: &str,
        mode: &str,
        shell_cmd: &str,
    ) -> Result<PtySession, String> {
        if !self.probe_docker().await {
            return Err("Docker daemon is not connected".into());
        }
        let info = self
            .docker
            .inspect_container(container_id, None)
            .await
            .map_err(|e| e.to_string())?;
        let is_tty = info.config.and_then(|c| c.tty).unwrap_or(false);

        if mode == "attach" {
            let AttachContainerResults { output, input } = self
                .docker
                .attach_container(
                    container_id,
                    Some(AttachContainerOptions::<String> {
                        stdin: Some(true),
                        stdout: Some(true),
                        stderr: Some(true),
                        stream: Some(true),
                        ..Default::default()
                    }),
                )
                .await
                .map_err(|e| e.to_string())?;
            return Ok(PtySession {
                output,
                input,
                resizer: PtyResizer {
                    exec_id: None,
                    container_id: container_id.to_string(),
                    docker: self.docker.clone(),
                    is_tty,
                },
            });
        }

        let created = self
            .docker
            .create_exec(
                container_id,
                CreateExecOptions {
                    cmd: Some(vec![shell_cmd]),
                    attach_stdin: Some(true),
                    attach_stdout: Some(true),
                    attach_stderr: Some(true),
                    tty: Some(true),
                    env: Some(vec!["TERM=xterm-256color"]),
                    ..Default::default()
                },
            )
            .await
            .map_err(|e| e.to_string())?;

        match self
            .docker
            .start_exec(
                &created.id,
                Some(StartExecOptions {
                    detach: false,
                    tty: true,
                    ..Default::default()
                }),
            )
            .await
            .map_err(|e| e.to_string())?
        {
            StartExecResults::Attached { output, input } => Ok(PtySession {
                output,
                input,
                resizer: PtyResizer {
                    exec_id: Some(created.id),
                    container_id: container_id.to_string(),
                    docker: self.docker.clone(),
                    is_tty: true,
                },
            }),
            StartExecResults::Detached => Err("Unexpected detached exec stream".into()),
        }
    }

    pub async fn get_network_map(&self) -> NetworkMapGraph {
        if !self.probe_docker().await {
            return NetworkMapGraph {
                docker_connected: false,
                generated_at: Utc::now().timestamp_millis(),
                networks: vec![],
                containers: vec![],
                edges: vec![],
                peer_links: vec![],
            };
        }

        let (raw_nets_res, (_, summaries)) = tokio::join!(
            self.docker.list_networks(None::<ListNetworksOptions<String>>),
            self.list_containers()
        );
        let raw_nets = raw_nets_res.unwrap_or_default();

        let detail_futs = summaries
            .iter()
            .map(|c| self.get_container_detail(&c.id, false));
        let details: Vec<ContainerDetail> = futures_util::future::join_all(detail_futs)
            .await
            .into_iter()
            .filter_map(|(_, d)| d)
            .collect();

        let networks: Vec<DockerNetworkInfo> = raw_nets
            .into_iter()
            .filter(|n| {
                n.name.as_deref() != Some("none")
                    || n.containers.as_ref().map(|c| !c.is_empty()).unwrap_or(false)
            })
            .map(|n| {
                let id = n.id.clone().unwrap_or_default();
                let short_id: String = id.chars().take(12).collect();
                let ipam_cfg = n
                    .ipam
                    .and_then(|ip| ip.config)
                    .and_then(|mut v| if v.is_empty() { None } else { Some(v.remove(0)) });
                DockerNetworkInfo {
                    id,
                    short_id,
                    name: n.name.unwrap_or_else(|| "unnamed".into()),
                    driver: n.driver.unwrap_or_else(|| "bridge".into()),
                    scope: n.scope.unwrap_or_else(|| "local".into()),
                    internal: n.internal.unwrap_or(false),
                    attachable: n.attachable.unwrap_or(false),
                    enable_ipv6: n.enable_ipv6.unwrap_or(false),
                    subnet: ipam_cfg
                        .as_ref()
                        .and_then(|c| c.subnet.clone())
                        .unwrap_or_else(|| "—".into()),
                    gateway: ipam_cfg
                        .as_ref()
                        .and_then(|c| c.gateway.clone())
                        .unwrap_or_else(|| "—".into()),
                    created: n.created.unwrap_or_default(),
                    container_ids: vec![],
                }
            })
            .collect();

        build_network_map_graph(true, networks, &details)
    }

    pub async fn get_disk_usage_report(&self) -> DockerDiskUsageReport {
        if !self.probe_docker().await {
            return empty_disk_usage_report(false);
        }
        match self.docker.df().await {
            Ok(df) => build_disk_usage_report(&df),
            Err(_) => empty_disk_usage_report(true),
        }
    }

    async fn raw_build_prune(&self, item_id: Option<&str>) -> Result<(u64, usize), String> {
        #[derive(Deserialize)]
        #[serde(rename_all = "PascalCase")]
        struct BuildPruneBody {
            caches_deleted: Option<Vec<String>>,
            space_reclaimed: Option<u64>,
        }

        let mut path = String::from("/build/prune");
        if let Some(id) = item_id {
            let filter_json = serde_json::json!({ "id": [id] }).to_string();
            let encoded = url::form_urlencoded::byte_serialize(filter_json.as_bytes())
                .collect::<String>();
            path.push_str(&format!("?filters={encoded}"));
        }

        if let Some(ref base) = self.endpoint_url {
            let u = Url::parse(base).map_err(|e| e.to_string())?;
            let url = format!(
                "{}://{}:{}{path}",
                u.scheme(),
                u.host_str().unwrap_or("127.0.0.1"),
                u.port().unwrap_or(2375)
            );
            let res = self
                .http
                .post(&url)
                .send()
                .await
                .map_err(|e| e.to_string())?;
            let body: BuildPruneBody = res.json().await.unwrap_or(BuildPruneBody {
                caches_deleted: None,
                space_reclaimed: None,
            });
            return Ok((
                body.space_reclaimed.unwrap_or(0),
                body.caches_deleted.map(|v| v.len()).unwrap_or(0),
            ));
        }

        #[cfg(unix)]
        {
            use tokio::io::{AsyncReadExt, AsyncWriteExt};
            let sock = std::env::var("DOCKER_HOST")
                .ok()
                .and_then(|s| s.strip_prefix("unix://").map(str::to_string))
                .unwrap_or_else(|| "/var/run/docker.sock".into());
            let mut stream = tokio::net::UnixStream::connect(&sock)
                .await
                .map_err(|e| e.to_string())?;
            let req = format!(
                "POST {path} HTTP/1.1\r\nHost: localhost\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            );
            stream
                .write_all(req.as_bytes())
                .await
                .map_err(|e| e.to_string())?;
            let mut raw = Vec::new();
            stream
                .read_to_end(&mut raw)
                .await
                .map_err(|e| e.to_string())?;
            let text = String::from_utf8_lossy(&raw);
            let json_part = text
                .split_once("\r\n\r\n")
                .map(|(_, b)| b)
                .unwrap_or("{}");
            // Handle chunked encoding if present by grabbing JSON braces
            let trimmed = match (json_part.find('{'), json_part.rfind('}')) {
                (Some(s), Some(e)) if e >= s => &json_part[s..=e],
                _ => "{}",
            };
            let body: BuildPruneBody =
                serde_json::from_str(trimmed).unwrap_or(BuildPruneBody {
                    caches_deleted: None,
                    space_reclaimed: None,
                });
            return Ok((
                body.space_reclaimed.unwrap_or(0),
                body.caches_deleted.map(|v| v.len()).unwrap_or(0),
            ));
        }

        #[cfg(not(unix))]
        {
            Err("Build cache prune requires unix:// or http:// Docker socket".into())
        }
    }

    pub async fn prune_storage(
        &self,
        target: &str,
        item_id: Option<&str>,
    ) -> Result<(u64, usize), String> {
        if !self.probe_docker().await {
            return Err("Docker daemon is not connected".into());
        }

        if let Some(id) = item_id {
            match target {
                "images" | "dangling_images" => {
                    self.docker
                        .remove_image(id, None, None)
                        .await
                        .map_err(|e| e.to_string())?;
                    return Ok((0, 1));
                }
                "containers" => {
                    self.docker
                        .remove_container(id, None)
                        .await
                        .map_err(|e| e.to_string())?;
                    return Ok((0, 1));
                }
                "volumes" => {
                    self.docker
                        .remove_volume(id, None)
                        .await
                        .map_err(|e| e.to_string())?;
                    return Ok((0, 1));
                }
                "build_cache" => {
                    return self.raw_build_prune(Some(id)).await;
                }
                _ => return Err("Unsupported prune target".into()),
            }
        }

        let mut reclaimed = 0u64;
        let mut deleted = 0usize;

        if target == "all" || target == "containers" {
            if let Ok(res) = self
                .docker
                .prune_containers(None::<PruneContainersOptions<String>>)
                .await
            {
                reclaimed += res.space_reclaimed.unwrap_or(0).max(0) as u64;
                deleted += res.containers_deleted.map(|v| v.len()).unwrap_or(0);
            }
        }
        if target == "all" || target == "dangling_images" || target == "images" {
            let mut filters = HashMap::new();
            filters.insert(
                "dangling",
                vec![if target == "dangling_images" { "true" } else { "false" }],
            );
            if let Ok(res) = self
                .docker
                .prune_images(Some(PruneImagesOptions { filters }))
                .await
            {
                reclaimed += res.space_reclaimed.unwrap_or(0).max(0) as u64;
                deleted += res.images_deleted.map(|v| v.len()).unwrap_or(0);
            }
        }
        if target == "all" || target == "volumes" {
            if let Ok(res) = self
                .docker
                .prune_volumes(None::<PruneVolumesOptions<String>>)
                .await
            {
                reclaimed += res.space_reclaimed.unwrap_or(0).max(0) as u64;
                deleted += res.volumes_deleted.map(|v| v.len()).unwrap_or(0);
            }
        }
        if target == "all" || target == "build_cache" {
            if let Ok((bytes, count)) = self.raw_build_prune(None).await {
                reclaimed += bytes;
                deleted += count;
            }
        }

        Ok((reclaimed, deleted))
    }

    pub async fn check_single_container_update(
        &self,
        id: &str,
        force: bool,
    ) -> Result<ContainerUpdateInfo, String> {
        if !force {
            let now = Utc::now().timestamp_millis();
            if let Some(cached) = self.update_cache.read().unwrap().get(id).cloned() {
                if now - cached.checked_at < UPDATE_CACHE_TTL_MS {
                    return Ok(cached);
                }
            }
        }
        let info = self
            .docker
            .inspect_container(id, None)
            .await
            .map_err(|e| e.to_string())?;
        let image = info.config.and_then(|c| c.image).unwrap_or_default();
        let res = check_image_update(&self.docker, &self.http, id, &image).await;
        self.update_cache
            .write()
            .unwrap()
            .insert(id.to_string(), res.clone());
        Ok(res)
    }

    pub async fn check_container_updates(&self, force: bool) -> Vec<ContainerUpdateInfo> {
        if !self.probe_docker().await {
            return vec![];
        }
        let (_, containers) = self.list_containers().await;
        let now = Utc::now().timestamp_millis();
        let futs = containers.into_iter().map(|c| async move {
            if !force {
                if let Some(cached) = self.update_cache.read().unwrap().get(&c.id).cloned() {
                    if now - cached.checked_at < UPDATE_CACHE_TTL_MS {
                        return cached;
                    }
                }
            }
            let res = check_image_update(&self.docker, &self.http, &c.id, &c.image).await;
            self.update_cache
                .write()
                .unwrap()
                .insert(c.id.clone(), res.clone());
            res
        });
        futures_util::future::join_all(futs).await
    }

    pub async fn update_container(&self, container_id: &str) -> Result<serde_json::Value, String> {
        if !self.probe_docker().await {
            return Err("Docker daemon is not connected".into());
        }
        let result = update_container_in_place(&self.docker, &self.http, container_id).await?;
        self.update_cache.write().unwrap().remove(container_id);
        Ok(result)
    }
}
