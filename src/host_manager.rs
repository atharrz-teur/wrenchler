use reqwest::Client;
use std::collections::HashMap;
use std::sync::{Arc, RwLock};
use std::time::Duration;

use crate::config_store::ConfigStore;
use crate::docker_service::DockerService;
use crate::types::{HostConfigEntry, HostHealthStatus, HostKind};

pub struct HostManager {
    config: Arc<ConfigStore>,
    http: Client,
    docker_services: RwLock<HashMap<String, Arc<DockerService>>>,
}

impl HostManager {
    pub fn new(config: Arc<ConfigStore>, local_service: Arc<DockerService>) -> Self {
        let mut map = HashMap::new();
        map.insert("local".to_string(), local_service);
        let http = Client::builder()
            .timeout(Duration::from_millis(2500))
            .build()
            .unwrap_or_else(|_| Client::new());

        Self {
            config,
            http,
            docker_services: RwLock::new(map),
        }
    }

    pub fn get_docker_service(&self, host_id: &str) -> Arc<DockerService> {
        if host_id.is_empty() || host_id == "local" {
            return self.docker_services.read().unwrap().get("local").unwrap().clone();
        }
        if let Some(existing) = self.docker_services.read().unwrap().get(host_id).cloned() {
            return existing;
        }
        let entry = self
            .config
            .get_hosts()
            .into_iter()
            .find(|h| h.id == host_id);
        let Some(entry) = entry else {
            return self.docker_services.read().unwrap().get("local").unwrap().clone();
        };
        if entry.kind != HostKind::DockerTcp {
            return self.docker_services.read().unwrap().get("local").unwrap().clone();
        }

        let svc = Arc::new(DockerService::connect_tcp(&entry.endpoint));
        self.docker_services
            .write()
            .unwrap()
            .insert(host_id.to_string(), Arc::clone(&svc));
        svc
    }

    pub fn get_host_entry(&self, host_id: &str) -> Option<HostConfigEntry> {
        self.config
            .get_hosts()
            .into_iter()
            .find(|h| h.id == host_id)
    }

    pub fn remove_cached_host(&self, host_id: &str) {
        if host_id != "local" {
            self.docker_services.write().unwrap().remove(host_id);
        }
    }

    pub async fn list_host_statuses(&self) -> Vec<HostHealthStatus> {
        let hosts = self.config.get_hosts();
        let futs = hosts.into_iter().map(|h| async move {
            if h.kind == HostKind::WrenchlerAgent {
                let base = h.endpoint.trim_end_matches('/').to_string();
                let mut h_req = self.http.get(format!("{base}/api/health"));
                let mut c_req = self.http.get(format!("{base}/api/containers"));
                if let Some(ref tok) = h.token {
                    h_req = h_req.bearer_auth(tok);
                    c_req = c_req.bearer_auth(tok);
                }

                return match tokio::join!(h_req.send(), c_req.send()) {
                    (Ok(hr), Ok(cr)) => {
                        let health_json = hr.json::<serde_json::Value>().await.unwrap_or_default();
                        let cont_json = cr.json::<serde_json::Value>().await.unwrap_or_default();
                        let connected = health_json
                            .get("ok")
                            .and_then(|v| v.as_bool())
                            .unwrap_or(false);
                        let docker_version = health_json
                            .get("dockerVersion")
                            .and_then(|v| v.as_str())
                            .map(str::to_string);
                        let container_count = cont_json
                            .get("containers")
                            .and_then(|v| v.as_array())
                            .map(|v| v.len())
                            .unwrap_or(0);

                        HostHealthStatus {
                            id: h.id,
                            name: h.name,
                            kind: h.kind,
                            endpoint: h.endpoint,
                            connected,
                            container_count,
                            docker_version,
                            hostname: None,
                            error: None,
                        }
                    }
                    (Err(e), _) | (_, Err(e)) => HostHealthStatus {
                        id: h.id,
                        name: h.name,
                        kind: h.kind,
                        endpoint: h.endpoint,
                        connected: false,
                        container_count: 0,
                        docker_version: None,
                        hostname: None,
                        error: Some(e.to_string()),
                    },
                };
            }

            let svc = self.get_docker_service(&h.id);
            if !svc.is_connected().await {
                return HostHealthStatus {
                    id: h.id,
                    name: h.name,
                    kind: h.kind,
                    endpoint: h.endpoint,
                    connected: false,
                    container_count: 0,
                    docker_version: None,
                    hostname: None,
                    error: Some("Docker daemon unreachable".into()),
                };
            }
            let (ver, (_, list)) = tokio::join!(svc.get_docker_version(), svc.list_containers());
            HostHealthStatus {
                id: h.id,
                name: h.name,
                kind: h.kind,
                endpoint: h.endpoint,
                connected: true,
                container_count: list.len(),
                docker_version: ver,
                hostname: None,
                error: None,
            }
        });

        futures_util::future::join_all(futs).await
    }
}
