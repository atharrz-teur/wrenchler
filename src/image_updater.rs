use bollard::container::{
    Config as BollardContainerConfig, CreateContainerOptions, NetworkingConfig,
    RemoveContainerOptions, RenameContainerOptions, StopContainerOptions,
};
use bollard::image::CreateImageOptions;
use bollard::models::EndpointSettings;
use bollard::Docker;
use chrono::Utc;
use futures_util::StreamExt;
use regex::Regex;
use reqwest::Client;
use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;
use std::time::Duration;
use url::Url;

use crate::types::{ContainerUpdateInfo, ImageUpdateStatus};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedImageRef {
    pub raw: String,
    pub registry: String,
    pub repository: String,
    pub tag: String,
    pub pinned_digest: Option<String>,
    pub has_explicit_namespace_or_registry: bool,
}

const MANIFEST_ACCEPT: &str = "application/vnd.docker.distribution.manifest.list.v2+json, \
    application/vnd.oci.image.index.v1+json, \
    application/vnd.docker.distribution.manifest.v2+json, \
    application/vnd.oci.image.manifest.v1+json";

pub fn is_public_registry_host(registry: &str) -> bool {
    matches!(
        registry.to_ascii_lowercase().as_str(),
        "registry-1.docker.io"
            | "docker.io"
            | "index.docker.io"
            | "ghcr.io"
            | "quay.io"
            | "lscr.io"
            | "gcr.io"
            | "registry.k8s.io"
            | "mcr.microsoft.com"
    )
}

pub fn parse_image_reference(raw_image: &str) -> ParsedImageRef {
    let trimmed = raw_image.trim();
    let (without_digest, pinned_digest) = match trimmed.split_once('@') {
        Some((left, digest)) => (left, Some(digest.to_string())),
        None => (trimmed, None),
    };

    let last_slash = without_digest.rfind('/');
    let last_colon = without_digest.rfind(':');
    let has_tag = match (last_colon, last_slash) {
        (Some(c), Some(s)) => c > s,
        (Some(_), None) => true,
        _ => false,
    };

    let (name_part, tag) = if has_tag {
        let c = last_colon.unwrap();
        let t = &without_digest[c + 1..];
        (
            &without_digest[..c],
            if t.is_empty() { "latest" } else { t }.to_string(),
        )
    } else {
        (without_digest, "latest".to_string())
    };

    let parts: Vec<&str> = name_part.split('/').collect();
    if parts.len() == 1 {
        return ParsedImageRef {
            raw: trimmed.to_string(),
            registry: "registry-1.docker.io".into(),
            repository: format!("library/{}", parts[0]),
            tag,
            pinned_digest,
            has_explicit_namespace_or_registry: false,
        };
    }

    let first = parts[0];
    let looks_like_domain = first.contains('.') || first.contains(':') || first == "localhost";
    if looks_like_domain {
        let registry = if first == "docker.io" || first == "index.docker.io" {
            "registry-1.docker.io".to_string()
        } else {
            first.to_string()
        };
        return ParsedImageRef {
            raw: trimmed.to_string(),
            registry,
            repository: parts[1..].join("/"),
            tag,
            pinned_digest,
            has_explicit_namespace_or_registry: true,
        };
    }

    ParsedImageRef {
        raw: trimmed.to_string(),
        registry: "registry-1.docker.io".into(),
        repository: name_part.to_string(),
        tag,
        pinned_digest,
        has_explicit_namespace_or_registry: true,
    }
}

fn bearer_param_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r#"(\w+)="([^"]*)""#).unwrap())
}

fn parse_bearer_challenge(header: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    for caps in bearer_param_re().captures_iter(header) {
        map.insert(caps[1].to_ascii_lowercase(), caps[2].to_string());
    }
    map
}

async fn fetch_remote_manifest_digest(http: &Client, parsed: &ParsedImageRef) -> Option<String> {
    let manifest_url = format!(
        "https://{}/v2/{}/manifests/{}",
        parsed.registry, parsed.repository, parsed.tag
    );

    let mut res = http
        .head(&manifest_url)
        .header("Accept", MANIFEST_ACCEPT)
        .timeout(Duration::from_secs(5))
        .send()
        .await
        .ok()?;

    if res.status().as_u16() == 401 {
        let www_auth = res
            .headers()
            .get("www-authenticate")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        let challenge = parse_bearer_challenge(www_auth);
        let realm = challenge.get("realm")?;
        let mut token_url = Url::parse(realm).ok()?;
        {
            let mut qp = token_url.query_pairs_mut();
            if let Some(svc) = challenge.get("service") {
                qp.append_pair("service", svc);
            }
            let scope = challenge
                .get("scope")
                .cloned()
                .unwrap_or_else(|| format!("repository:{}:pull", parsed.repository));
            qp.append_pair("scope", &scope);
        }

        let token_res = http
            .get(token_url)
            .timeout(Duration::from_secs(5))
            .send()
            .await
            .ok()?;
        if !token_res.status().is_success() {
            return None;
        }
        let token_json: serde_json::Value = token_res.json().await.ok()?;
        let token = token_json
            .get("token")
            .or_else(|| token_json.get("access_token"))
            .and_then(|v| v.as_str())?;

        res = http
            .head(&manifest_url)
            .header("Accept", MANIFEST_ACCEPT)
            .bearer_auth(token)
            .timeout(Duration::from_secs(5))
            .send()
            .await
            .ok()?;
    }

    if !res.status().is_success() {
        return None;
    }
    res.headers()
        .get("docker-content-digest")
        .and_then(|v| v.to_str().ok())
        .map(str::to_string)
}

pub async fn check_image_update(
    docker: &Docker,
    http: &Client,
    container_id: &str,
    image_name: &str,
) -> ContainerUpdateInfo {
    let checked_at = Utc::now().timestamp_millis();
    let parsed = parse_image_reference(image_name);

    if let Some(ref pinned) = parsed.pinned_digest {
        return ContainerUpdateInfo {
            container_id: container_id.to_string(),
            image: image_name.to_string(),
            is_open_source: is_public_registry_host(&parsed.registry),
            registry: Some(parsed.registry),
            repository: Some(parsed.repository),
            tag: Some(parsed.tag),
            source_url: None,
            local_digest: Some(pinned.clone()),
            remote_digest: None,
            status: ImageUpdateStatus::PinnedDigest,
            checked_at,
            error: None,
        };
    }

    let mut repo_digests: Vec<String> = Vec::new();
    let mut source_url: Option<String> = None;

    if let Ok(info) = docker.inspect_image(image_name).await {
        repo_digests = info.repo_digests.unwrap_or_default();
        if let Some(labels) = info.config.and_then(|c| c.labels) {
            source_url = labels
                .get("org.opencontainers.image.source")
                .or_else(|| labels.get("org.opencontainers.image.url"))
                .cloned();
        }
    }

    let local_digest = repo_digests
        .iter()
        .filter_map(|d| d.split_once('@').map(|(_, dig)| dig.to_string()))
        .find(|d| !d.is_empty());

    if !is_public_registry_host(&parsed.registry) {
        return ContainerUpdateInfo {
            container_id: container_id.to_string(),
            image: image_name.to_string(),
            is_open_source: false,
            registry: Some(parsed.registry),
            repository: Some(parsed.repository),
            tag: Some(parsed.tag),
            source_url,
            local_digest,
            remote_digest: None,
            status: ImageUpdateStatus::LocalOnly,
            checked_at,
            error: None,
        };
    }

    let Some(remote_digest) = fetch_remote_manifest_digest(http, &parsed).await else {
        let is_oss = source_url.is_some();
        let status = if parsed.has_explicit_namespace_or_registry && source_url.is_some() {
            ImageUpdateStatus::CheckFailed
        } else {
            ImageUpdateStatus::LocalOnly
        };
        return ContainerUpdateInfo {
            container_id: container_id.to_string(),
            image: image_name.to_string(),
            is_open_source: is_oss,
            registry: Some(parsed.registry),
            repository: Some(parsed.repository),
            tag: Some(parsed.tag),
            source_url,
            local_digest,
            remote_digest: None,
            status,
            checked_at,
            error: None,
        };
    };

    let matches_local = repo_digests
        .iter()
        .any(|d| d.ends_with(&format!("@{remote_digest}")));

    ContainerUpdateInfo {
        container_id: container_id.to_string(),
        image: image_name.to_string(),
        is_open_source: true,
        registry: Some(parsed.registry),
        repository: Some(parsed.repository),
        tag: Some(parsed.tag),
        source_url,
        local_digest,
        remote_digest: Some(remote_digest),
        status: if matches_local {
            ImageUpdateStatus::UpToDate
        } else {
            ImageUpdateStatus::UpdateAvailable
        },
        checked_at,
        error: None,
    }
}

pub async fn update_container_in_place(
    docker: &Docker,
    http: &Client,
    container_id: &str,
) -> Result<serde_json::Value, String> {
    let inspected = docker
        .inspect_container(container_id, None)
        .await
        .map_err(|e| format!("Inspect container failed: {e}"))?;

    let original_id = inspected.id.clone().unwrap_or_else(|| container_id.to_string());
    let original_name = inspected
        .name
        .as_deref()
        .unwrap_or(container_id)
        .trim_start_matches('/')
        .to_string();

    let cfg = inspected
        .config
        .clone()
        .ok_or_else(|| "Container config missing".to_string())?;
    let image_name = cfg
        .image
        .clone()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "Container has no image name".to_string())?;

    let check = check_image_update(docker, http, container_id, &image_name).await;
    if !check.is_open_source {
        return Err(format!(
            "Image \"{image_name}\" is a local/private image and cannot be pulled from a public open-source registry"
        ));
    }

    // 1. Pull latest image
    let mut pull_stream = docker.create_image(
        Some(CreateImageOptions {
            from_image: image_name.as_str(),
            ..Default::default()
        }),
        None,
        None,
    );
    while let Some(item) = pull_stream.next().await {
        if let Err(e) = item {
            return Err(format!("Image pull failed: {e}"));
        }
    }

    // 2. Preserve attached networks & aliases
    let mut endpoints_config: HashMap<String, EndpointSettings> = HashMap::new();
    if let Some(nets) = inspected.network_settings.and_then(|ns| ns.networks) {
        for (net_name, net_cfg) in nets {
            let aliases: Vec<String> = net_cfg
                .aliases
                .unwrap_or_default()
                .into_iter()
                .filter(|a| !original_id.starts_with(a.as_str()))
                .collect();
            endpoints_config.insert(
                net_name,
                EndpointSettings {
                    aliases: if aliases.is_empty() {
                        None
                    } else {
                        Some(aliases)
                    },
                    ipam_config: net_cfg.ipam_config,
                    ..Default::default()
                },
            );
        }
    }

    let was_running = inspected
        .state
        .as_ref()
        .and_then(|s| s.running)
        .unwrap_or(false);
    let backup_name = format!("{original_name}-wrenchler-backup-{}", Utc::now().timestamp_millis());

    // 3. Rename & stop old container so we can roll back if recreation fails
    docker
        .rename_container(
            &original_id,
            RenameContainerOptions {
                name: backup_name.as_str(),
            },
        )
        .await
        .map_err(|e| format!("Rename container failed: {e}"))?;

    if was_running {
        let _ = docker
            .stop_container(&original_id, Some(StopContainerOptions { t: 10 }))
            .await;
    }

    let new_cfg = BollardContainerConfig {
        image: Some(image_name.clone()),
        cmd: cfg.cmd,
        entrypoint: cfg.entrypoint,
        env: cfg.env,
        labels: cfg.labels,
        exposed_ports: cfg.exposed_ports,
        working_dir: cfg.working_dir,
        user: cfg.user,
        tty: cfg.tty,
        open_stdin: cfg.open_stdin,
        host_config: inspected.host_config,
        networking_config: if endpoints_config.is_empty() {
            None
        } else {
            Some(NetworkingConfig { endpoints_config })
        },
        ..Default::default()
    };

    let recreate_res: Result<String, String> = async {
        let created = docker
            .create_container(
                Some(CreateContainerOptions {
                    name: original_name.as_str(),
                    platform: None,
                }),
                new_cfg,
            )
            .await
            .map_err(|e| e.to_string())?;

        if was_running {
            docker
                .start_container::<String>(&created.id, None)
                .await
                .map_err(|e| e.to_string())?;
        }
        Ok(created.id)
    }
    .await;

    match recreate_res {
        Ok(new_id) => {
            let _ = docker
                .remove_container(
                    &original_id,
                    Some(RemoveContainerOptions {
                        force: false,
                        ..Default::default()
                    }),
                )
                .await;
            let _ = HashSet::<String>::new();
            Ok(serde_json::json!({
                "updatedContainerId": new_id,
                "image": image_name,
                "rolledBack": false
            }))
        }
        Err(err_msg) => {
            // Automatic rollback
            let _ = docker
                .remove_container(
                    &original_name,
                    Some(RemoveContainerOptions {
                        force: true,
                        ..Default::default()
                    }),
                )
                .await;
            let _ = docker
                .rename_container(
                    &original_id,
                    RenameContainerOptions {
                        name: original_name.as_str(),
                    },
                )
                .await;
            if was_running {
                let _ = docker.start_container::<String>(&original_id, None).await;
            }
            Err(format!(
                "Update failed and rolled back to previous container: {err_msg}"
            ))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_docker_hub_ghcr_and_local_image_refs() {
        let dh = parse_image_reference("mysql:8.4");
        assert_eq!(dh.registry, "registry-1.docker.io");
        assert_eq!(dh.repository, "library/mysql");
        assert_eq!(dh.tag, "8.4");
        assert!(!dh.has_explicit_namespace_or_registry);
        assert!(is_public_registry_host(&dh.registry));

        let gh = parse_image_reference("ghcr.io/decolua/9router:latest");
        assert_eq!(gh.registry, "ghcr.io");
        assert_eq!(gh.repository, "decolua/9router");
        assert_eq!(gh.tag, "latest");
        assert!(gh.has_explicit_namespace_or_registry);
        assert!(is_public_registry_host(&gh.registry));

        let priv_ref = parse_image_reference("registry.internal.corp/app:v2");
        assert!(!is_public_registry_host(&priv_ref.registry));
    }
}
