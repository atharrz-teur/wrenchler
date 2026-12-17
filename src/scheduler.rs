use chrono::{Datelike, Local, Timelike, Utc};
use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use crate::alert_engine::AlertEngine;
use crate::config_store::ConfigStore;
use crate::docker_service::DockerService;
use crate::types::{ImageUpdateStatus, ScheduleCadence, UpdateScope};

fn is_same_schedule_window(
    last_run_at: Option<i64>,
    cadence: ScheduleCadence,
    target_hour: u32,
) -> bool {
    let now = Local::now();
    if now.hour() != target_hour {
        return true;
    }
    if cadence == ScheduleCadence::Weekly && now.weekday().num_days_from_sunday() != 0 {
        return true;
    }
    let Some(last_ms) = last_run_at else {
        return false;
    };
    let Some(last_utc) = chrono::DateTime::from_timestamp_millis(last_ms) else {
        return false;
    };
    let last_local = last_utc.with_timezone(&Local);
    if cadence == ScheduleCadence::Daily {
        last_local.year() == now.year()
            && last_local.month() == now.month()
            && last_local.day() == now.day()
    } else {
        Utc::now().timestamp_millis() - last_ms < 6 * 86_400_000
    }
}

pub struct MaintenanceScheduler {
    config: Arc<ConfigStore>,
    docker_service: Arc<DockerService>,
    alert_engine: Arc<AlertEngine>,
}

impl MaintenanceScheduler {
    pub fn new(
        config: Arc<ConfigStore>,
        docker_service: Arc<DockerService>,
        alert_engine: Arc<AlertEngine>,
    ) -> Arc<Self> {
        let sched = Arc::new(Self {
            config,
            docker_service,
            alert_engine,
        });

        let cloned = Arc::clone(&sched);
        tokio::spawn(async move {
            let mut ticker = tokio::time::interval(Duration::from_secs(60));
            loop {
                ticker.tick().await;
                cloned.tick().await;
            }
        });

        sched
    }

    pub async fn run_prune_now(&self) -> (u64, usize) {
        let sched = self.config.get_prune_schedule();
        let mut reclaimed = 0u64;
        let mut deleted = 0usize;

        // Named volumes are intentionally never auto-pruned.
        if sched.include_dangling_images {
            if let Ok((b, d)) = self.docker_service.prune_storage("dangling_images", None).await {
                reclaimed += b;
                deleted += d;
            }
        }
        if sched.include_stopped_containers {
            if let Ok((b, d)) = self.docker_service.prune_storage("containers", None).await {
                reclaimed += b;
                deleted += d;
            }
        }
        if sched.include_build_cache {
            if let Ok((b, d)) = self.docker_service.prune_storage("build_cache", None).await {
                reclaimed += b;
                deleted += d;
            }
        }

        self.config.update_prune_schedule(
            None,
            None,
            None,
            None,
            None,
            None,
            Some(Utc::now().timestamp_millis()),
            Some(reclaimed),
        );
        (reclaimed, deleted)
    }

    pub async fn run_updates_now(&self) -> (u64, usize) {
        let sched = self.config.get_update_schedule();
        let ((_, containers), updates) = tokio::join!(
            self.docker_service.list_containers(),
            self.docker_service.check_container_updates(true)
        );
        let checked_count = updates.len();
        let update_by_id: HashMap<String, _> = updates
            .into_iter()
            .map(|u| (u.container_id.clone(), u))
            .collect();

        let mut updated_count = 0u64;

        for c in containers {
            let Some(u) = update_by_id.get(&c.id) else {
                continue;
            };
            if !u.is_open_source || u.status != ImageUpdateStatus::UpdateAvailable {
                continue;
            }

            let (_, detail_opt) = self.docker_service.get_container_detail(&c.id, false).await;
            let labels = detail_opt.map(|d| d.labels).unwrap_or_default();
            let opt_label = labels
                .get("dev.wrenchler.update")
                .or_else(|| labels.get("dev.dozzle.update"))
                .map(String::as_str);

            if opt_label == Some("off") {
                continue;
            }
            if sched.scope == UpdateScope::WrenchlerOnly && c.name != "wrenchler" {
                continue;
            }
            if sched.scope == UpdateScope::Labelled
                && opt_label != Some("auto")
                && c.name != "wrenchler"
            {
                continue;
            }

            if self.docker_service.update_container(&c.id).await.is_ok() {
                self.alert_engine
                    .notify_container_updated(&c.name, &c.image)
                    .await;
                updated_count += 1;
            }
        }

        self.config.update_update_schedule(
            None,
            None,
            None,
            None,
            Some(Utc::now().timestamp_millis()),
            Some(updated_count),
        );
        (updated_count, checked_count)
    }

    async fn tick(&self) {
        if !self.docker_service.is_connected().await {
            return;
        }
        let prune_sched = self.config.get_prune_schedule();
        if prune_sched.enabled
            && !is_same_schedule_window(prune_sched.last_run_at, prune_sched.cadence, prune_sched.hour)
        {
            self.run_prune_now().await;
        }

        let update_sched = self.config.get_update_schedule();
        if update_sched.enabled
            && !is_same_schedule_window(
                update_sched.last_run_at,
                update_sched.cadence,
                update_sched.hour,
            )
        {
            self.run_updates_now().await;
        }
    }
}
