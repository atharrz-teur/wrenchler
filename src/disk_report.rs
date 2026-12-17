use bollard::models::SystemDataUsageResponse;
use chrono::{DateTime, Utc};
use serde_json::Value;
use std::collections::HashMap;

use crate::types::{
    DockerDiskUsageReport, StorageCategory, StorageCategorySummary, StorageExplorerItem,
};

fn empty_categories() -> HashMap<StorageCategory, StorageCategorySummary> {
    let mut map = HashMap::new();
    for cat in [
        StorageCategory::Images,
        StorageCategory::Containers,
        StorageCategory::Volumes,
        StorageCategory::BuildCache,
    ] {
        map.insert(cat, StorageCategorySummary::default());
    }
    map
}

pub fn empty_disk_usage_report(docker_connected: bool) -> DockerDiskUsageReport {
    DockerDiskUsageReport {
        docker_connected,
        generated_at: Utc::now().timestamp_millis(),
        total_bytes: 0,
        reclaimable_bytes: 0,
        categories: empty_categories(),
        items: vec![],
    }
}

fn unix_secs_to_iso(secs: i64) -> String {
    DateTime::<Utc>::from_timestamp(secs.max(0), 0)
        .unwrap_or_else(Utc::now)
        .to_rfc3339()
}

/// Converts Docker Engine `/system/df` output into a categorized reclaimable report.
/// Build cache entries marked `InUse` OR `Shared` (backing active image layers) are
/// excluded from junk/reclaimable byte totals so numbers align with `docker system df`.
pub fn build_disk_usage_report(df: &SystemDataUsageResponse) -> DockerDiskUsageReport {
    let mut items: Vec<StorageExplorerItem> = Vec::new();

    for img in df.images.as_deref().unwrap_or(&[]) {
        let tags: Vec<&str> = img
            .repo_tags
            .iter()
            .map(String::as_str)
            .filter(|t| !t.is_empty() && *t != "<none>:<none>")
            .collect();
        let name = tags.first().copied().unwrap_or("<none>:<none>").to_string();
        let containers = img.containers.max(0);
        let in_use = containers > 0;
        let size_bytes = img.size.max(0) as u64;
        let shared_bytes = img.shared_size.max(0) as u64;
        let unique_size = size_bytes.saturating_sub(shared_bytes);
        let reclaimable = !in_use;
        let is_dangling = tags.is_empty();

        let mut meta = HashMap::new();
        meta.insert("containers".into(), Value::from(containers));
        meta.insert("dangling".into(), Value::from(is_dangling));

        items.push(StorageExplorerItem {
            id: img.id.clone(),
            category: StorageCategory::Images,
            name,
            path_or_ref: img
                .id
                .strip_prefix("sha256:")
                .unwrap_or(&img.id)
                .chars()
                .take(16)
                .collect(),
            size_bytes,
            reclaimable_bytes: if reclaimable {
                if shared_bytes > 0 {
                    unique_size
                } else {
                    size_bytes
                }
            } else {
                0
            },
            shared_bytes,
            in_use,
            reclaimable,
            reason: if in_use {
                format!(
                    "Active image ({containers} container{})",
                    if containers == 1 { "" } else { "s" }
                )
            } else if is_dangling {
                "Dangling untagged image (<none>:<none>)".into()
            } else {
                "Unused tagged image (0 containers)".into()
            },
            created_at: unix_secs_to_iso(img.created),
            last_used_at: None,
            meta,
        });
    }

    for c in df.containers.as_deref().unwrap_or(&[]) {
        let id = c.id.clone().unwrap_or_default();
        let name = c
            .names
            .as_deref()
            .and_then(|n| n.first())
            .map(|s| s.trim_start_matches('/').to_string())
            .unwrap_or_else(|| id.chars().take(12).collect());
        let state = c
            .state
            .clone()
            .unwrap_or_else(|| "created".into())
            .to_ascii_lowercase();
        let in_use = state == "running";
        let rw_size = c.size_rw.unwrap_or(0).max(0) as u64;
        let root_fs = c.size_root_fs.unwrap_or(0).max(0) as u64;

        let mut meta = HashMap::new();
        meta.insert("state".into(), Value::String(state.clone()));
        if let Some(img) = &c.image {
            meta.insert("image".into(), Value::String(img.clone()));
        }
        meta.insert("rootFsBytes".into(), Value::from(root_fs));

        let short: String = id.chars().take(12).collect();
        let status_label = c.status.clone().unwrap_or_else(|| state.clone());

        items.push(StorageExplorerItem {
            id,
            category: StorageCategory::Containers,
            name,
            path_or_ref: format!("/var/lib/docker/containers/{short}"),
            size_bytes: rw_size,
            reclaimable_bytes: if in_use { 0 } else { rw_size },
            shared_bytes: root_fs.saturating_sub(rw_size),
            in_use,
            reclaimable: !in_use,
            reason: if in_use {
                format!("Running container RW layer ({status_label})")
            } else {
                format!("Stopped container RW layer ({status_label})")
            },
            created_at: unix_secs_to_iso(c.created.unwrap_or(0)),
            last_used_at: None,
            meta,
        });
    }

    for v in df.volumes.as_deref().unwrap_or(&[]) {
        let ref_count = v.usage_data.as_ref().map(|u| u.ref_count.max(0)).unwrap_or(0);
        let size_bytes = v.usage_data.as_ref().map(|u| u.size.max(0) as u64).unwrap_or(0);
        let in_use = ref_count > 0;

        let mut meta = HashMap::new();
        meta.insert("driver".into(), Value::String(v.driver.clone()));
        meta.insert("refCount".into(), Value::from(ref_count));

        items.push(StorageExplorerItem {
            id: v.name.clone(),
            category: StorageCategory::Volumes,
            name: v.name.clone(),
            path_or_ref: if v.mountpoint.is_empty() {
                format!("/var/lib/docker/volumes/{}", v.name)
            } else {
                v.mountpoint.clone()
            },
            size_bytes,
            reclaimable_bytes: if in_use { 0 } else { size_bytes },
            shared_bytes: 0,
            in_use,
            reclaimable: !in_use,
            reason: if in_use {
                format!(
                    "Mounted volume ({ref_count} container ref{})",
                    if ref_count == 1 { "" } else { "s" }
                )
            } else {
                "Orphaned volume (0 container mounts)".into()
            },
            created_at: v
                .created_at
                .clone()
                .unwrap_or_else(|| Utc::now().to_rfc3339()),
            last_used_at: None,
            meta,
        });
    }

    for bc in df.build_cache.as_deref().unwrap_or(&[]) {
        let id = bc.id.clone().unwrap_or_default();
        let active_build = bc.in_use.unwrap_or(false);
        let shared = bc.shared.unwrap_or(false);
        let in_use = active_build || shared;
        let size_bytes = bc.size.unwrap_or(0).max(0) as u64;
        let bc_type = bc
            .typ
            .map(|t| t.to_string().to_ascii_lowercase())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "regular".into());
        let short10: String = id.chars().take(10).collect();
        let short14: String = id.chars().take(14).collect();
        let desc = bc
            .description
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| format!("{bc_type} ({short10})"));

        let mut meta = HashMap::new();
        meta.insert("type".into(), Value::String(bc_type.clone()));
        meta.insert("shared".into(), Value::from(shared));
        meta.insert("usageCount".into(), Value::from(bc.usage_count.unwrap_or(0)));

        items.push(StorageExplorerItem {
            id,
            category: StorageCategory::BuildCache,
            name: desc,
            path_or_ref: format!("buildkit://{short14}"),
            size_bytes,
            reclaimable_bytes: if in_use { 0 } else { size_bytes },
            shared_bytes: if shared { size_bytes } else { 0 },
            in_use,
            reclaimable: !in_use,
            reason: if active_build {
                format!("Active build cache ({bc_type})")
            } else if shared {
                format!("Shared with active image layers ({bc_type})")
            } else {
                format!("Reclaimable {bc_type} build cache")
            },
            created_at: bc
                .created_at
                .clone()
                .unwrap_or_else(|| Utc::now().to_rfc3339()),
            last_used_at: bc.last_used_at.clone(),
            meta,
        });
    }

    let mut categories = empty_categories();
    let mut total_bytes = 0u64;
    let mut reclaimable_bytes = 0u64;

    for item in &items {
        if let Some(cat) = categories.get_mut(&item.category) {
            cat.total_bytes += item.size_bytes;
            cat.reclaimable_bytes += item.reclaimable_bytes;
            cat.count += 1;
            if item.reclaimable {
                cat.junk_count += 1;
            }
        }
        total_bytes += item.size_bytes;
        reclaimable_bytes += item.reclaimable_bytes;
    }

    DockerDiskUsageReport {
        docker_connected: true,
        generated_at: Utc::now().timestamp_millis(),
        total_bytes,
        reclaimable_bytes,
        categories,
        items,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use bollard::models::BuildCache;

    #[test]
    fn excludes_in_use_and_shared_build_cache_from_reclaimable_junk() {
        let df = SystemDataUsageResponse {
            build_cache: Some(vec![
                BuildCache {
                    id: Some("bc-active".into()),
                    in_use: Some(true),
                    shared: Some(false),
                    size: Some(500_000),
                    usage_count: Some(1),
                    ..Default::default()
                },
                BuildCache {
                    id: Some("bc-shared".into()),
                    in_use: Some(false),
                    shared: Some(true),
                    size: Some(1_125_000_000),
                    usage_count: Some(2),
                    ..Default::default()
                },
                BuildCache {
                    id: Some("bc-orphan".into()),
                    in_use: Some(false),
                    shared: Some(false),
                    size: Some(250_000_000),
                    usage_count: Some(0),
                    ..Default::default()
                },
            ]),
            ..Default::default()
        };

        let report = build_disk_usage_report(&df);
        let bc = report.categories.get(&StorageCategory::BuildCache).unwrap();
        assert_eq!(bc.count, 3);
        assert_eq!(bc.junk_count, 1);
        assert_eq!(bc.reclaimable_bytes, 250_000_000);
        assert_eq!(report.reclaimable_bytes, 250_000_000);
        let shared = report.items.iter().find(|i| i.id == "bc-shared").unwrap();
        assert!(shared.in_use);
        assert!(!shared.reclaimable);
    }
}
