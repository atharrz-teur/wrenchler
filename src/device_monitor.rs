use chrono::Utc;
use std::collections::HashMap;
use std::fs;
use std::path::Path;
use std::sync::{Arc, Mutex, RwLock};
use sysinfo::{Components, Disks, Networks, System};

use crate::types::{
    CpuTelemetry, DeviceTelemetry, DiskMetric, FanMetric, HostIdentity, MemoryTelemetry,
    NetInterfaceMetric, SensorCategory, SensorStatus, TelemetryHistoryPoint, ThermalSensor,
};

const HISTORY_LIMIT: usize = 60;

fn thermal_status(celsius: f64, max: i32) -> SensorStatus {
    if celsius >= (max - 12) as f64 || celsius >= 78.0 {
        SensorStatus::Hot
    } else if celsius >= 58.0 {
        SensorStatus::Warm
    } else {
        SensorStatus::Cool
    }
}

fn classify_sensor_category(name: &str) -> SensorCategory {
    let lower = name.to_ascii_lowercase();
    if lower.contains("gpu") || lower.contains("amdgpu") || lower.contains("nvidia") {
        SensorCategory::Gpu
    } else if lower.contains("nvme") || lower.contains("ssd") || lower.contains("drivetemp") {
        SensorCategory::Nvme
    } else if lower.contains("pkg")
        || lower.contains("package")
        || lower.contains("cpu")
        || lower.contains("core")
        || lower.contains("x86")
        || lower.contains("tctl")
        || lower.contains("tdie")
    {
        SensorCategory::Cpu
    } else if lower.contains("ambient") || lower.contains("sodimm") {
        SensorCategory::Ambient
    } else {
        SensorCategory::Board
    }
}

fn read_linux_host_identity() -> (Option<String>, Option<String>) {
    let hostname = fs::read_to_string("/host/etc/hostname")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let mut distro = None;
    for path in ["/host/etc/os-release", "/etc/os-release"] {
        if let Ok(content) = fs::read_to_string(path) {
            for line in content.lines() {
                if let Some(rest) = line.strip_prefix("PRETTY_NAME=") {
                    let clean = rest.trim().trim_matches('"').trim();
                    if !clean.is_empty() {
                        distro = Some(clean.to_string());
                        break;
                    }
                }
            }
            if distro.is_some() {
                break;
            }
        }
    }
    (hostname, distro)
}

/// Reads Linux kernel `hwmon` and `thermal_zone` hardware probes (preferring `/host/sys` when
/// running inside a Docker container with `-v /sys:/host/sys:ro`).
fn read_linux_sys_sensors() -> (Vec<ThermalSensor>, Vec<FanMetric>) {
    let mut thermals = Vec::new();
    let mut fans = Vec::new();

    for sys_root in ["/host/sys", "/sys"] {
        let hwmon_dir = Path::new(sys_root).join("class/hwmon");
        if let Ok(entries) = fs::read_dir(&hwmon_dir) {
            for entry in entries.flatten() {
                let hw_path = entry.path();
                let hw_name = entry.file_name().to_string_lossy().into_owned();
                let chip_name = fs::read_to_string(hw_path.join("name"))
                    .map(|s| s.trim().to_string())
                    .unwrap_or_else(|_| hw_name.clone());

                if let Ok(files) = fs::read_dir(&hw_path) {
                    for f in files.flatten() {
                        let fname = f.file_name().to_string_lossy().into_owned();
                        if let Some(prefix) = fname.strip_suffix("_input") {
                            if prefix.starts_with("temp") {
                                let raw_c = fs::read_to_string(f.path())
                                    .ok()
                                    .and_then(|s| s.trim().parse::<f64>().ok())
                                    .map(|v| v / 1000.0)
                                    .unwrap_or(0.0);
                                if raw_c <= 0.0 || raw_c > 150.0 {
                                    continue;
                                }
                                let label_text =
                                    fs::read_to_string(hw_path.join(format!("{prefix}_label")))
                                        .ok()
                                        .map(|s| s.trim().to_string())
                                        .filter(|s| !s.is_empty())
                                        .unwrap_or_else(|| prefix.to_string());

                                let max_c =
                                    fs::read_to_string(hw_path.join(format!("{prefix}_max")))
                                        .ok()
                                        .and_then(|s| s.trim().parse::<f64>().ok())
                                        .map(|v| (v / 1000.0).round() as i32)
                                        .filter(|&v| v > 30)
                                        .unwrap_or(90);

                                let crit_c =
                                    fs::read_to_string(hw_path.join(format!("{prefix}_crit")))
                                        .ok()
                                        .and_then(|s| s.trim().parse::<f64>().ok())
                                        .map(|v| (v / 1000.0).round() as i32)
                                        .filter(|&v| v > 30)
                                        .unwrap_or(105);

                                thermals.push(ThermalSensor {
                                    id: format!("{hw_name}-{prefix}"),
                                    label: format!("{chip_name} · {label_text}"),
                                    category: classify_sensor_category(&format!(
                                        "{chip_name} {label_text}"
                                    )),
                                    celsius: (raw_c * 10.0).round() / 10.0,
                                    max_celsius: max_c,
                                    critical_celsius: crit_c,
                                    status: thermal_status(raw_c, max_c),
                                });
                            } else if prefix.starts_with("fan") {
                                if let Some(rpm) = fs::read_to_string(f.path())
                                    .ok()
                                    .and_then(|s| s.trim().parse::<u32>().ok())
                                    .filter(|&v| v <= 15000)
                                {
                                    let fan_label = fs::read_to_string(
                                        hw_path.join(format!("{prefix}_label")),
                                    )
                                    .ok()
                                    .map(|s| s.trim().to_string())
                                    .filter(|s| !s.is_empty())
                                    .map(|lbl| format!("{chip_name} · {lbl}"))
                                    .unwrap_or_else(|| format!("{chip_name} {prefix}"));
                                    fans.push(FanMetric {
                                        id: format!("{hw_name}-{prefix}"),
                                        label: fan_label,
                                        rpm,
                                        max_rpm: 4200,
                                    });
                                }
                            }
                        }
                    }
                }
            }
        }

        if thermals.is_empty() {
            let thermal_dir = Path::new(sys_root).join("class/thermal");
            if let Ok(entries) = fs::read_dir(&thermal_dir) {
                for entry in entries.flatten() {
                    let name = entry.file_name().to_string_lossy().into_owned();
                    if !name.starts_with("thermal_zone") {
                        continue;
                    }
                    let p = entry.path();
                    let label = fs::read_to_string(p.join("type"))
                        .map(|s| s.trim().to_string())
                        .unwrap_or_else(|_| name.clone());
                    let raw_c = fs::read_to_string(p.join("temp"))
                        .ok()
                        .and_then(|s| s.trim().parse::<f64>().ok())
                        .map(|v| v / 1000.0)
                        .unwrap_or(0.0);
                    if raw_c <= 0.0 || raw_c > 150.0 {
                        continue;
                    }
                    thermals.push(ThermalSensor {
                        id: format!("linux-{name}"),
                        label: label.clone(),
                        category: classify_sensor_category(&label),
                        celsius: (raw_c * 10.0).round() / 10.0,
                        max_celsius: 95,
                        critical_celsius: 105,
                        status: thermal_status(raw_c, 95),
                    });
                }
            }
        }

        if !thermals.is_empty() || !fans.is_empty() {
            break;
        }
    }

    (thermals, fans)
}

struct MonitorInner {
    sys: System,
    networks: Networks,
    disks: Disks,
    components: Components,
    prev_net: HashMap<String, (u64, u64, i64)>,
    history: Vec<TelemetryHistoryPoint>,
    host_override_name: Option<String>,
    host_override_distro: Option<String>,
}

pub struct DeviceMonitor {
    inner: Mutex<MonitorInner>,
    latest: RwLock<DeviceTelemetry>,
}

impl DeviceMonitor {
    pub fn new() -> Arc<Self> {
        let mut sys = System::new_all();
        sys.refresh_all();
        let networks = Networks::new_with_refreshed_list();
        let disks = Disks::new_with_refreshed_list();
        let components = Components::new_with_refreshed_list();
        let (h_name, h_distro) = if cfg!(target_os = "linux") {
            read_linux_host_identity()
        } else {
            (None, None)
        };

        let mut inner = MonitorInner {
            sys,
            networks,
            disks,
            components,
            prev_net: HashMap::new(),
            history: Vec::new(),
            host_override_name: h_name,
            host_override_distro: h_distro,
        };
        let initial = Self::snapshot(&mut inner);
        let monitor = Arc::new(Self {
            inner: Mutex::new(inner),
            latest: RwLock::new(initial),
        });

        let cloned = Arc::clone(&monitor);
        tokio::spawn(async move {
            let mut ticker = tokio::time::interval(std::time::Duration::from_millis(2200));
            loop {
                ticker.tick().await;
                let clone_for_blocking = Arc::clone(&cloned);
                if let Ok(snap) = tokio::task::spawn_blocking(move || {
                    let mut guard = clone_for_blocking.inner.lock().unwrap();
                    Self::snapshot(&mut guard)
                })
                .await
                {
                    *cloned.latest.write().unwrap() = snap;
                }
            }
        });

        monitor
    }

    fn snapshot(inner: &mut MonitorInner) -> DeviceTelemetry {
        inner.sys.refresh_cpu_all();
        inner.sys.refresh_memory();
        inner.networks.refresh(true);
        inner.disks.refresh(true);
        inner.components.refresh(true);

        let now = Utc::now().timestamp_millis();
        let per_core_load: Vec<f64> = inner
            .sys
            .cpus()
            .iter()
            .map(|c| ((c.cpu_usage() as f64) * 10.0).round() / 10.0)
            .collect();
        let total_load_percent = if per_core_load.is_empty() {
            0.0
        } else {
            let avg = per_core_load.iter().sum::<f64>() / (per_core_load.len() as f64);
            (avg * 10.0).round() / 10.0
        };

        let first_cpu = inner.sys.cpus().first();
        let cpu_brand = first_cpu
            .map(|c| c.brand().trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "Local Host CPU".into());
        let speed_ghz = first_cpu
            .map(|c| ((c.frequency() as f64 / 1000.0) * 100.0).round() / 100.0)
            .filter(|&v| v > 0.0)
            .unwrap_or(3.2);
        let cores = inner.sys.cpus().len().max(1);
        let physical_cores = inner.sys.physical_core_count().unwrap_or((cores / 2).max(1));
        let load_avg = System::load_average();

        let total_mem = inner.sys.total_memory();
        let available_mem = inner.sys.available_memory().max(inner.sys.free_memory());
        let used_mem = total_mem.saturating_sub(available_mem);
        let memory_percent = if total_mem > 0 {
            (((used_mem as f64 / total_mem as f64) * 100.0) * 10.0).round() / 10.0
        } else {
            0.0
        };

        let (mut thermals, fans) = if cfg!(target_os = "linux") {
            read_linux_sys_sensors()
        } else {
            (Vec::new(), Vec::new())
        };

        if thermals.is_empty() {
            for (idx, comp) in inner.components.iter().enumerate() {
                if let Some(t) = comp.temperature() {
                    if t > 0.0 && t <= 150.0 {
                        let lbl = comp.label().to_string();
                        let crit = comp.critical().unwrap_or(105.0).round() as i32;
                        let max_c = comp
                            .max()
                            .map(|m| m.round() as i32)
                            .filter(|&v| v > 30)
                            .unwrap_or(95);
                        thermals.push(ThermalSensor {
                            id: format!("comp-{idx}"),
                            label: lbl.clone(),
                            category: classify_sensor_category(&lbl),
                            celsius: (t as f64 * 10.0).round() / 10.0,
                            max_celsius: max_c,
                            critical_celsius: crit.max(60),
                            status: thermal_status(t as f64, max_c),
                        });
                    }
                }
            }
        }

        let mut disks = Vec::new();
        for d in inner.disks.list() {
            let total = d.total_space();
            if total == 0 {
                continue;
            }
            let avail = d.available_space();
            let used = total.saturating_sub(avail);
            let mount = d.mount_point().to_string_lossy().into_owned();
            // On Linux host in Docker, skip virtual container overlay mounts unless root
            if cfg!(target_os = "linux")
                && mount != "/"
                && (mount.starts_with("/etc") || mount.starts_with("/app"))
            {
                continue;
            }
            let pct = (((used as f64 / total as f64) * 100.0) * 10.0).round() / 10.0;
            disks.push(DiskMetric {
                device: d.name().to_string_lossy().into_owned(),
                mount,
                fs_type: d.file_system().to_string_lossy().into_owned(),
                used_bytes: used,
                total_bytes: total,
                used_percent: pct,
                read_bps: 0,
                write_bps: 0,
            });
        }

        let mut nics = Vec::new();
        for (iface_name, net_data) in inner.networks.list() {
            let ip4 = net_data
                .ip_networks()
                .iter()
                .find_map(|ip| match ip.addr {
                    std::net::IpAddr::V4(v4) if !v4.is_loopback() => Some(v4.to_string()),
                    _ => None,
                });
            let Some(ip4_str) = ip4 else { continue };
            let rx_total = net_data.total_received();
            let tx_total = net_data.total_transmitted();
            let (rx_bps, tx_bps) = match inner.prev_net.get(iface_name) {
                Some(&(prx, ptx, pts)) if now > pts => {
                    let secs = ((now - pts) as f64) / 1000.0;
                    (
                        ((rx_total.saturating_sub(prx) as f64) / secs).round() as u64,
                        ((tx_total.saturating_sub(ptx) as f64) / secs).round() as u64,
                    )
                }
                _ => (0, 0),
            };
            inner
                .prev_net
                .insert(iface_name.clone(), (rx_total, tx_total, now));

            nics.push(NetInterfaceMetric {
                iface: iface_name.clone(),
                ip4: ip4_str,
                mac: net_data.mac_address().to_string(),
                speed_mbps: 1000,
                operstate: "up".into(),
                rx_bps,
                tx_bps,
            });
        }
        nics.truncate(6);

        let max_temp = thermals.iter().map(|t| t.celsius).fold(0.0f64, f64::max);
        let net_rx_bps: u64 = nics.iter().map(|n| n.rx_bps).sum();
        let net_tx_bps: u64 = nics.iter().map(|n| n.tx_bps).sum();

        inner.history.push(TelemetryHistoryPoint {
            timestamp: now,
            cpu_percent: total_load_percent,
            memory_percent,
            max_temp_celsius: max_temp,
            net_rx_bps,
            net_tx_bps,
        });
        if inner.history.len() > HISTORY_LIMIT {
            let excess = inner.history.len() - HISTORY_LIMIT;
            inner.history.drain(0..excess);
        }

        let hostname = inner
            .host_override_name
            .clone()
            .or_else(System::host_name)
            .unwrap_or_else(|| "local-host".into());
        let distro = inner
            .host_override_distro
            .clone()
            .or_else(System::long_os_version)
            .unwrap_or_else(|| std::env::consts::OS.to_string());

        DeviceTelemetry {
            timestamp: now,
            host: HostIdentity {
                hostname,
                platform: std::env::consts::OS.to_string(),
                distro,
                kernel: System::kernel_version().unwrap_or_default(),
                arch: std::env::consts::ARCH.to_string(),
                uptime_seconds: System::uptime(),
                docker_version: None,
            },
            cpu: CpuTelemetry {
                brand: cpu_brand,
                cores,
                physical_cores,
                speed_ghz,
                total_load_percent,
                per_core_load,
                load_avg_1m: (load_avg.one * 100.0).round() / 100.0,
                load_avg_5m: (load_avg.five * 100.0).round() / 100.0,
                load_avg_15m: (load_avg.fifteen * 100.0).round() / 100.0,
            },
            memory: MemoryTelemetry {
                total_bytes: total_mem,
                used_bytes: used_mem,
                active_bytes: used_mem,
                cached_bytes: total_mem.saturating_sub(used_mem + inner.sys.free_memory()),
                free_bytes: inner.sys.free_memory(),
                swap_total_bytes: inner.sys.total_swap(),
                swap_used_bytes: inner.sys.used_swap(),
            },
            thermals,
            fans,
            gpus: vec![],
            disks,
            network_interfaces: nics,
            history: inner.history.clone(),
        }
    }

    pub fn get_latest(&self) -> DeviceTelemetry {
        self.latest.read().unwrap().clone()
    }
}
