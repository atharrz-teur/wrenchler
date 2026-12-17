use chrono::Utc;
use regex::Regex;
use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;

use crate::types::{
    ContainerDetail, ContainerState, ContainerSummary, DockerNetworkInfo, NetworkMapEdge,
    NetworkMapGraph, PeerLink, PeerLinkKind,
};

fn url_host_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"^[a-zA-Z][a-zA-Z0-9+.-]*://(?:[^/@\s]+@)?([a-zA-Z0-9_.-]+)(?::\d+)?")
            .unwrap()
    })
}

fn env_host_key_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)(?:^|_)HOST$").unwrap())
}

fn hostname_val_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[a-zA-Z0-9_.-]+$").unwrap())
}

fn extract_host_tokens_from_env(env_list: &[String]) -> Vec<(String, String)> {
    let mut results = Vec::new();
    for item in env_list {
        let Some((k_raw, v_raw)) = item.split_once('=') else {
            continue;
        };
        let key = k_raw.trim();
        let val = v_raw.trim();
        if key.is_empty() || val.is_empty() {
            continue;
        }
        if let Some(caps) = url_host_re().captures(val) {
            if let Some(host) = caps.get(1) {
                results.push((key.to_string(), host.as_str().to_ascii_lowercase()));
                continue;
            }
        }
        if env_host_key_re().is_match(key) && hostname_val_re().is_match(val) {
            results.push((key.to_string(), val.to_ascii_lowercase()));
        }
    }
    results
}

pub fn extract_container_peer_links(containers: &[ContainerDetail]) -> Vec<PeerLink> {
    let mut links = Vec::new();
    let mut pair_set: HashSet<String> = HashSet::new();

    let mut by_stack_service: HashMap<String, usize> = HashMap::new();
    let mut by_host_alias: HashMap<String, Vec<usize>> = HashMap::new();
    let mut by_stack: HashMap<String, Vec<usize>> = HashMap::new();

    let register_alias = |alias: &str, idx: usize, map: &mut HashMap<String, Vec<usize>>| {
        let key = alias.trim().to_ascii_lowercase();
        if key.is_empty() || key == "localhost" || key == "127.0.0.1" || key == "0.0.0.0" {
            return;
        }
        let list = map.entry(key).or_default();
        if !list.contains(&idx) {
            list.push(idx);
        }
    };

    for (idx, c) in containers.iter().enumerate() {
        register_alias(&c.summary.name, idx, &mut by_host_alias);
        let stack = c
            .summary
            .stack
            .as_deref()
            .or_else(|| c.labels.get("com.docker.compose.project").map(String::as_str));
        let svc = c
            .summary
            .service
            .as_deref()
            .or_else(|| c.labels.get("com.docker.compose.service").map(String::as_str));

        if let (Some(st), Some(sv)) = (stack, svc) {
            by_stack_service.insert(format!("{st}::{sv}"), idx);
        }
        if let Some(st) = stack {
            by_stack.entry(st.to_string()).or_default().push(idx);
        }
        for net in &c.network_details {
            for alias in &net.aliases {
                register_alias(alias, idx, &mut by_host_alias);
            }
        }
    }

    let kind_str = |k: PeerLinkKind| match k {
        PeerLinkKind::DependsOn => "depends_on",
        PeerLinkKind::EnvRef => "env_ref",
        PeerLinkKind::StackCluster => "stack_cluster",
        PeerLinkKind::NetMode => "net_mode",
    };

    let sorted_pair = |a: &str, b: &str| -> String {
        if a <= b {
            format!("{a}<->{b}")
        } else {
            format!("{b}<->{a}")
        }
    };

    let push_peer = |pair_set: &mut HashSet<String>,
                     links: &mut Vec<PeerLink>,
                     src: &ContainerDetail,
                     dst: &ContainerDetail,
                     kind: PeerLinkKind,
                     label: String,
                     stack_name: Option<String>| {
        if src.summary.id == dst.summary.id {
            return;
        }
        let k_str = kind_str(kind);
        let dedup_key = format!("{k_str}::{}", sorted_pair(&src.summary.id, &dst.summary.id));
        if !pair_set.insert(dedup_key) {
            return;
        }
        links.push(PeerLink {
            id: format!("{k_str}::{}->{}", src.summary.short_id, dst.summary.short_id),
            source_id: src.summary.id.clone(),
            target_id: dst.summary.id.clone(),
            kind,
            label,
            stack_name,
            active: src.summary.state == ContainerState::Running
                && dst.summary.state == ContainerState::Running,
        });
    };

    // 1. Explicit Docker Compose depends_on & Env host references
    for c in containers {
        let stack = c
            .summary
            .stack
            .clone()
            .or_else(|| c.labels.get("com.docker.compose.project").cloned());

        if let (Some(st), Some(deps_raw)) = (
            stack.as_deref(),
            c.labels.get("com.docker.compose.depends_on"),
        ) {
            for part in deps_raw.split(',') {
                let dep_service = part.split(':').next().unwrap_or("").trim();
                if dep_service.is_empty() {
                    continue;
                }
                if let Some(&target_idx) = by_stack_service.get(&format!("{st}::{dep_service}")) {
                    push_peer(
                        &mut pair_set,
                        &mut links,
                        c,
                        &containers[target_idx],
                        PeerLinkKind::DependsOn,
                        format!("depends_on:{dep_service}"),
                        Some(st.to_string()),
                    );
                }
            }
        }

        for (key, host) in extract_host_tokens_from_env(&c.env) {
            if let Some(target_indices) = by_host_alias.get(&host) {
                for &t_idx in target_indices {
                    let target = &containers[t_idx];
                    if target.summary.id == c.summary.id {
                        continue;
                    }
                    let shares_network = c
                        .summary
                        .networks
                        .iter()
                        .any(|n| target.summary.networks.contains(n));
                    if shares_network || c.summary.networks.is_empty() {
                        push_peer(
                            &mut pair_set,
                            &mut links,
                            c,
                            target,
                            PeerLinkKind::EnvRef,
                            key.clone(),
                            stack.clone(),
                        );
                    }
                }
            }
        }
    }

    // 2. Bind services sharing a Compose stack into a connected cluster
    let mut stack_edges = Vec::new();
    for (stack, member_indices) in &by_stack {
        if member_indices.len() < 2 {
            continue;
        }
        let anchor_idx = member_indices
            .iter()
            .copied()
            .find(|&idx| {
                let svc = containers[idx].summary.service.as_deref().unwrap_or("");
                svc.contains("loadbalancer") || svc.contains("web")
            })
            .unwrap_or(member_indices[0]);

        let anchor = &containers[anchor_idx];
        for &m_idx in member_indices {
            if m_idx == anchor_idx {
                continue;
            }
            let member = &containers[m_idx];
            let pair = sorted_pair(&anchor.summary.id, &member.summary.id);
            let already_direct = pair_set.contains(&format!("depends_on::{pair}"))
                || pair_set.contains(&format!("env_ref::{pair}"));
            if !already_direct {
                stack_edges.push((anchor_idx, m_idx, stack.clone()));
            }
        }
    }
    for (a_idx, m_idx, stack) in stack_edges {
        push_peer(
            &mut pair_set,
            &mut links,
            &containers[a_idx],
            &containers[m_idx],
            PeerLinkKind::StackCluster,
            format!("stack:{stack}"),
            Some(stack),
        );
    }

    links
}

pub fn build_network_map_graph(
    docker_connected: bool,
    networks: Vec<DockerNetworkInfo>,
    containers: &[ContainerDetail],
) -> NetworkMapGraph {
    let mut normalized_networks = networks;
    let mut net_idx_by_id: HashMap<String, usize> = HashMap::new();
    let mut net_idx_by_name: HashMap<String, usize> = HashMap::new();

    for (i, n) in normalized_networks.iter().enumerate() {
        net_idx_by_id.insert(n.id.clone(), i);
        net_idx_by_name.insert(n.name.clone(), i);
    }

    let mut edges = Vec::new();
    let mut summaries: Vec<ContainerSummary> = Vec::with_capacity(containers.len());

    for detail in containers {
        summaries.push(detail.summary.clone());
        let total_traffic =
            detail.summary.stats.net_rx_rate_bps + detail.summary.stats.net_tx_rate_bps;
        let edge_count = detail.network_details.len().max(1) as u64;
        let running = detail.summary.state == ContainerState::Running;

        for att in &detail.network_details {
            let Some(&net_idx) = net_idx_by_id
                .get(&att.network_id)
                .or_else(|| net_idx_by_name.get(&att.network_name))
            else {
                continue;
            };

            let target_net = &mut normalized_networks[net_idx];
            if !target_net.container_ids.contains(&detail.summary.id) {
                target_net.container_ids.push(detail.summary.id.clone());
            }

            edges.push(NetworkMapEdge {
                id: format!("{}::{}", target_net.id, detail.summary.id),
                source: target_net.id.clone(),
                target: detail.summary.id.clone(),
                network_id: target_net.id.clone(),
                network_name: target_net.name.clone(),
                ip_address: att.ip_address.clone(),
                aliases: att.aliases.clone(),
                traffic_bps: if running {
                    total_traffic / edge_count
                } else {
                    0
                },
                active: running,
            });
        }
    }

    let peer_links = extract_container_peer_links(containers);
    NetworkMapGraph {
        docker_connected,
        generated_at: Utc::now().timestamp_millis(),
        networks: normalized_networks,
        containers: summaries,
        edges,
        peer_links,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::{ContainerNetworkAttachment, ContainerStats};

    fn make_detail(
        id: &str,
        name: &str,
        stack: Option<&str>,
        svc: Option<&str>,
        env: Vec<&str>,
        depends_on: Option<&str>,
    ) -> ContainerDetail {
        let mut labels = HashMap::new();
        if let Some(st) = stack {
            labels.insert("com.docker.compose.project".into(), st.into());
        }
        if let Some(sv) = svc {
            labels.insert("com.docker.compose.service".into(), sv.into());
        }
        if let Some(deps) = depends_on {
            labels.insert("com.docker.compose.depends_on".into(), deps.into());
        }
        ContainerDetail {
            summary: ContainerSummary {
                id: id.into(),
                short_id: id.chars().take(6).collect(),
                name: name.into(),
                image: "nginx:alpine".into(),
                state: ContainerState::Running,
                status: "Up".into(),
                health: Some("none".into()),
                created: 1,
                started_at: None,
                restart_count: 0,
                stack: stack.map(str::to_string),
                service: svc.map(str::to_string),
                has_named_volume: Some(false),
                disk_rw_bytes: None,
                disk_root_fs_bytes: None,
                ports: vec![],
                networks: vec!["internal_docker_network".into()],
                stats: ContainerStats::default(),
            },
            command: String::new(),
            entrypoint: vec![],
            env: env.into_iter().map(str::to_string).collect(),
            labels,
            mounts: vec![],
            network_details: vec![ContainerNetworkAttachment {
                network_id: "net-1".into(),
                network_name: "internal_docker_network".into(),
                ip_address: "172.19.0.10".into(),
                gateway: "172.19.0.1".into(),
                mac_address: String::new(),
                aliases: vec![name.into()],
            }],
        }
    }

    #[test]
    fn connects_bound_compose_and_env_peers() {
        let lb = make_detail(
            "lb-1",
            "webcapo-loadbalancer",
            Some("mandupacapo"),
            Some("loadbalancer"),
            vec![],
            Some("app1:service_started:false,app2:service_started:false"),
        );
        let app1 = make_detail(
            "app-1",
            "mandupacapo-web-a",
            Some("mandupacapo"),
            Some("app1"),
            vec!["DB_HOST=mysql_db"],
            None,
        );
        let db = make_detail(
            "db-1",
            "mysql_db",
            Some("databases"),
            Some("mysql"),
            vec![],
            None,
        );
        let net = DockerNetworkInfo {
            id: "net-1".into(),
            short_id: "net1".into(),
            name: "internal_docker_network".into(),
            driver: "bridge".into(),
            scope: "local".into(),
            internal: false,
            attachable: false,
            enable_ipv6: false,
            subnet: "172.19.0.0/16".into(),
            gateway: "172.19.0.1".into(),
            created: "2026-12-17T00:00:00Z".into(),
            container_ids: vec![],
        };
        let graph = build_network_map_graph(true, vec![net], &[lb, app1, db]);
        assert!(graph
            .peer_links
            .iter()
            .any(|l| l.source_id == "lb-1" && l.target_id == "app-1" && l.kind == PeerLinkKind::DependsOn));
        assert!(graph
            .peer_links
            .iter()
            .any(|l| l.source_id == "app-1" && l.target_id == "db-1" && l.kind == PeerLinkKind::EnvRef));
    }
}
