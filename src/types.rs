use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ContainerState {
    Running,
    Paused,
    Exited,
    Restarting,
    Created,
    Dead,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContainerPort {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ip: Option<String>,
    pub private_port: u16,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub public_port: Option<u16>,
    #[serde(rename = "type")]
    pub proto: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContainerMount {
    #[serde(rename = "type")]
    pub mount_type: String,
    pub source: String,
    pub destination: String,
    pub mode: String,
    pub rw: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContainerNetworkAttachment {
    pub network_id: String,
    pub network_name: String,
    pub ip_address: String,
    pub gateway: String,
    pub mac_address: String,
    pub aliases: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContainerStats {
    pub cpu_percent: f64,
    pub memory_usage_bytes: u64,
    pub memory_limit_bytes: u64,
    pub memory_percent: f64,
    pub net_rx_bytes: u64,
    pub net_tx_bytes: u64,
    pub net_rx_rate_bps: u64,
    pub net_tx_rate_bps: u64,
    pub block_read_bytes: u64,
    pub block_write_bytes: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub block_read_rate_bps: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub block_write_rate_bps: Option<u64>,
    pub pids: u64,
    pub timestamp: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContainerSummary {
    pub id: String,
    pub short_id: String,
    pub name: String,
    pub image: String,
    pub state: ContainerState,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub health: Option<String>,
    pub created: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub started_at: Option<String>,
    pub restart_count: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stack: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub service: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub has_named_volume: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub disk_rw_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub disk_root_fs_bytes: Option<u64>,
    pub ports: Vec<ContainerPort>,
    pub networks: Vec<String>,
    pub stats: ContainerStats,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContainerDetail {
    #[serde(flatten)]
    pub summary: ContainerSummary,
    pub command: String,
    pub entrypoint: Vec<String>,
    pub env: Vec<String>,
    pub labels: HashMap<String, String>,
    pub mounts: Vec<ContainerMount>,
    pub network_details: Vec<ContainerNetworkAttachment>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ImageUpdateStatus {
    UpdateAvailable,
    UpToDate,
    LocalOnly,
    PinnedDigest,
    CheckFailed,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContainerUpdateInfo {
    pub container_id: String,
    pub image: String,
    pub is_open_source: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub registry: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub repository: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tag: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub local_digest: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remote_digest: Option<String>,
    pub status: ImageUpdateStatus,
    pub checked_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LogLevel {
    Info,
    Warn,
    Error,
    Debug,
    Fatal,
    Trace,
    Unknown,
}

impl LogLevel {
    pub fn as_str(&self) -> &'static str {
        match self {
            LogLevel::Info => "info",
            LogLevel::Warn => "warn",
            LogLevel::Error => "error",
            LogLevel::Debug => "debug",
            LogLevel::Fatal => "fatal",
            LogLevel::Trace => "trace",
            LogLevel::Unknown => "unknown",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LogStream {
    Stdout,
    Stderr,
}

impl LogStream {
    pub fn as_str(&self) -> &'static str {
        match self {
            LogStream::Stdout => "stdout",
            LogStream::Stderr => "stderr",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LogEntry {
    pub id: String,
    pub container_id: String,
    pub container_name: String,
    pub timestamp: String,
    pub stream: LogStream,
    pub level: LogLevel,
    pub message: String,
    pub raw: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub json: Option<serde_json::Map<String, serde_json::Value>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DockerNetworkInfo {
    pub id: String,
    pub short_id: String,
    pub name: String,
    pub driver: String,
    pub scope: String,
    pub internal: bool,
    pub attachable: bool,
    #[serde(rename = "enableIPv6")]
    pub enable_ipv6: bool,
    pub subnet: String,
    pub gateway: String,
    pub created: String,
    pub container_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NetworkMapEdge {
    pub id: String,
    pub source: String,
    pub target: String,
    pub network_id: String,
    pub network_name: String,
    pub ip_address: String,
    pub aliases: Vec<String>,
    pub traffic_bps: u64,
    pub active: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PeerLinkKind {
    DependsOn,
    EnvRef,
    StackCluster,
    NetMode,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerLink {
    pub id: String,
    pub source_id: String,
    pub target_id: String,
    pub kind: PeerLinkKind,
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stack_name: Option<String>,
    pub active: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NetworkMapGraph {
    pub docker_connected: bool,
    pub generated_at: i64,
    pub networks: Vec<DockerNetworkInfo>,
    pub containers: Vec<ContainerSummary>,
    pub edges: Vec<NetworkMapEdge>,
    pub peer_links: Vec<PeerLink>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SensorCategory {
    Cpu,
    Gpu,
    Nvme,
    Board,
    Ambient,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SensorStatus {
    Cool,
    Warm,
    Hot,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThermalSensor {
    pub id: String,
    pub label: String,
    pub category: SensorCategory,
    pub celsius: f64,
    pub max_celsius: i32,
    pub critical_celsius: i32,
    pub status: SensorStatus,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiskMetric {
    pub device: String,
    pub mount: String,
    pub fs_type: String,
    pub used_bytes: u64,
    pub total_bytes: u64,
    pub used_percent: f64,
    pub read_bps: u64,
    pub write_bps: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NetInterfaceMetric {
    pub iface: String,
    pub ip4: String,
    pub mac: String,
    pub speed_mbps: u32,
    pub operstate: String,
    pub rx_bps: u64,
    pub tx_bps: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FanMetric {
    pub id: String,
    pub label: String,
    pub rpm: u32,
    pub max_rpm: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GpuMetric {
    pub name: String,
    pub utilization_percent: f64,
    #[serde(rename = "memoryUsedMB")]
    pub memory_used_mb: f64,
    #[serde(rename = "memoryTotalMB")]
    pub memory_total_mb: f64,
    pub temperature_celsius: Option<f64>,
    pub power_watts: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostIdentity {
    pub hostname: String,
    pub platform: String,
    pub distro: String,
    pub kernel: String,
    pub arch: String,
    pub uptime_seconds: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub docker_version: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CpuTelemetry {
    pub brand: String,
    pub cores: usize,
    pub physical_cores: usize,
    pub speed_ghz: f64,
    pub total_load_percent: f64,
    pub per_core_load: Vec<f64>,
    #[serde(rename = "loadAvg1m")]
    pub load_avg_1m: f64,
    #[serde(rename = "loadAvg5m")]
    pub load_avg_5m: f64,
    #[serde(rename = "loadAvg15m")]
    pub load_avg_15m: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryTelemetry {
    pub total_bytes: u64,
    pub used_bytes: u64,
    pub active_bytes: u64,
    pub cached_bytes: u64,
    pub free_bytes: u64,
    pub swap_total_bytes: u64,
    pub swap_used_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TelemetryHistoryPoint {
    pub timestamp: i64,
    pub cpu_percent: f64,
    pub memory_percent: f64,
    pub max_temp_celsius: f64,
    pub net_rx_bps: u64,
    pub net_tx_bps: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceTelemetry {
    pub timestamp: i64,
    pub host: HostIdentity,
    pub cpu: CpuTelemetry,
    pub memory: MemoryTelemetry,
    pub thermals: Vec<ThermalSensor>,
    pub fans: Vec<FanMetric>,
    pub gpus: Vec<GpuMetric>,
    pub disks: Vec<DiskMetric>,
    pub network_interfaces: Vec<NetInterfaceMetric>,
    pub history: Vec<TelemetryHistoryPoint>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StorageCategory {
    Images,
    Containers,
    Volumes,
    BuildCache,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageExplorerItem {
    pub id: String,
    pub category: StorageCategory,
    pub name: String,
    pub path_or_ref: String,
    pub size_bytes: u64,
    pub reclaimable_bytes: u64,
    pub shared_bytes: u64,
    pub in_use: bool,
    pub reclaimable: bool,
    pub reason: String,
    pub created_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_used_at: Option<String>,
    pub meta: HashMap<String, serde_json::Value>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageCategorySummary {
    pub total_bytes: u64,
    pub reclaimable_bytes: u64,
    pub count: usize,
    pub junk_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DockerDiskUsageReport {
    pub docker_connected: bool,
    pub generated_at: i64,
    pub total_bytes: u64,
    pub reclaimable_bytes: u64,
    pub categories: HashMap<StorageCategory, StorageCategorySummary>,
    pub items: Vec<StorageExplorerItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SecuritySettings {
    pub auth_enabled: bool,
    pub username: String,
    pub enable_actions: bool,
    pub enable_shell: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthSessionState {
    pub auth_required: bool,
    pub authenticated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    pub enable_actions: bool,
    pub enable_shell: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HostKind {
    Local,
    DockerTcp,
    WrenchlerAgent,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostConfigEntry {
    pub id: String,
    pub name: String,
    pub kind: HostKind,
    pub endpoint: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub token: Option<String>,
    pub added_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostHealthStatus {
    pub id: String,
    pub name: String,
    pub kind: HostKind,
    pub endpoint: String,
    pub connected: bool,
    pub container_count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub docker_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hostname: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AlertKind {
    Event,
    Metric,
    Log,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AlertRule {
    pub id: String,
    pub name: String,
    pub kind: AlertKind,
    pub enabled: bool,
    pub container_filter: String,
    pub expression: String,
    pub window_seconds: u64,
    pub cooldown_seconds: u64,
    pub triggered_count: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_triggered_at: Option<i64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DestinationKind {
    Webhook,
    Discord,
    Slack,
    Ntfy,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AlertDestination {
    pub id: String,
    pub name: String,
    pub kind: DestinationKind,
    pub url: String,
    pub enabled: bool,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AlertTriggerEvent {
    pub id: String,
    pub rule_id: String,
    pub rule_name: String,
    pub container_name: String,
    pub summary: String,
    pub timestamp: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ScheduleCadence {
    Daily,
    Weekly,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PruneScheduleConfig {
    pub enabled: bool,
    pub cadence: ScheduleCadence,
    pub hour: u32,
    pub include_dangling_images: bool,
    pub include_stopped_containers: bool,
    pub include_build_cache: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_run_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_reclaimed_bytes: Option<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UpdateScope {
    WrenchlerOnly,
    Labelled,
    AllOpenSource,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateScheduleConfig {
    pub enabled: bool,
    pub cadence: ScheduleCadence,
    pub hour: u32,
    pub scope: UpdateScope,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_run_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_updated_count: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WrenchlerInstanceConfig {
    pub security: SecuritySettings,
    pub hosts: Vec<HostConfigEntry>,
    pub alerts: Vec<AlertRule>,
    pub destinations: Vec<AlertDestination>,
    pub prune_schedule: PruneScheduleConfig,
    pub update_schedule: UpdateScheduleConfig,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlQueryResponse {
    pub columns: Vec<String>,
    pub rows: Vec<serde_json::Map<String, serde_json::Value>>,
    pub row_count: usize,
    pub scanned_logs: usize,
    pub elapsed_ms: f64,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn serializes_camel_case_contract_fields_matching_frontend() {
        let gpu = GpuMetric {
            name: "GPU".into(),
            utilization_percent: 12.0,
            memory_used_mb: 256.0,
            memory_total_mb: 4096.0,
            temperature_celsius: Some(50.0),
            power_watts: None,
        };
        let gpu_json = serde_json::to_value(gpu).unwrap();
        assert_eq!(gpu_json.get("memoryUsedMB").and_then(|v| v.as_f64()), Some(256.0));
        assert_eq!(gpu_json.get("memoryTotalMB").and_then(|v| v.as_f64()), Some(4096.0));

        let net = DockerNetworkInfo {
            id: "n1".into(),
            short_id: "n1".into(),
            name: "internal_docker_network".into(),
            driver: "bridge".into(),
            scope: "local".into(),
            internal: false,
            attachable: false,
            enable_ipv6: true,
            subnet: "172.19.0.0/16".into(),
            gateway: "172.19.0.1".into(),
            created: "2026-12-17T00:00:00Z".into(),
            container_ids: vec![],
        };
        let net_json = serde_json::to_value(net).unwrap();
        assert_eq!(net_json.get("enableIPv6").and_then(|v| v.as_bool()), Some(true));
        assert!(net_json.get("containerIds").is_some());
    }
}
