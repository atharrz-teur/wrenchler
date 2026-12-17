mod alert_engine;
mod config_store;
mod device_monitor;
mod disk_report;
mod docker_service;
mod host_manager;
mod image_updater;
mod log_parser;
mod network_mapper;
mod scheduler;
mod sql_engine;
mod types;

use axum::{
    body::Body,
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        Path as AxumPath, Query, Request, State,
    },
    http::{header, HeaderMap, HeaderValue, Method, StatusCode, Uri},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{delete, get, patch, post, put},
    Json, Router,
};
use bollard::container::{LogOutput, LogsOptions};
use chrono::Utc;
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::AsyncWriteExt;
use tower_http::services::{ServeDir, ServeFile};
use url::Url;

use crate::alert_engine::AlertEngine;
use crate::config_store::ConfigStore;
use crate::device_monitor::DeviceMonitor;
use crate::docker_service::DockerService;
use crate::host_manager::HostManager;
use crate::log_parser::parse_raw_log_line;
use crate::scheduler::MaintenanceScheduler;
use crate::sql_engine::run_log_sql_query;
use crate::types::{
    AlertKind, AuthSessionState, DestinationKind, HostKind, LogStream, ScheduleCadence, UpdateScope,
};

const COOKIE_NAME: &str = "wrenchler_session";

#[derive(Clone)]
struct AppState {
    config: Arc<ConfigStore>,
    local_docker: Arc<DockerService>,
    host_manager: Arc<HostManager>,
    device_monitor: Arc<DeviceMonitor>,
    alert_engine: Arc<AlertEngine>,
    scheduler: Arc<MaintenanceScheduler>,
    http_proxy: reqwest::Client,
}

fn json_err(status: StatusCode, msg: impl Into<String>) -> Response {
    (status, Json(serde_json::json!({ "error": msg.into() }))).into_response()
}

fn parse_cookies(headers: &HeaderMap) -> HashMap<String, String> {
    let mut map = HashMap::new();
    let Some(raw) = headers.get(header::COOKIE).and_then(|v| v.to_str().ok()) else {
        return map;
    };
    for part in raw.split(';') {
        if let Some((k, v)) = part.split_once('=') {
            let key = k.trim();
            if !key.is_empty() {
                let decoded = url::form_urlencoded::parse(v.trim().as_bytes())
                    .map(|(dk, dv)| if dv.is_empty() { dk.into_owned() } else { format!("{dk}={dv}") })
                    .collect::<String>();
                map.insert(key.to_string(), decoded);
            }
        }
    }
    map
}

fn authenticated_user(state: &AppState, headers: &HeaderMap) -> Option<String> {
    let (sec, _) = state.config.get_security();
    if !sec.auth_enabled {
        return Some(sec.username);
    }
    let cookies = parse_cookies(headers);
    let cookie_tok = cookies.get(COOKIE_NAME).map(String::as_str);
    let bearer_tok = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.strip_prefix("Bearer "))
        .map(str::trim);

    cookie_tok
        .or(bearer_tok)
        .and_then(|t| state.config.verify_session_token(t))
}

async fn require_auth_middleware(
    State(state): State<AppState>,
    req: Request,
    next: Next,
) -> Response {
    let (sec, _) = state.config.get_security();
    if !sec.auth_enabled {
        return next.run(req).await;
    }
    if authenticated_user(&state, req.headers()).is_none() {
        return json_err(StatusCode::UNAUTHORIZED, "Authentication required");
    }
    next.run(req).await
}

fn extract_host_id(params: &HashMap<String, String>) -> String {
    params
        .get("hostId")
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "local".into())
}

async fn maybe_proxy_agent(
    state: &AppState,
    method: Method,
    uri: &Uri,
    host_id: &str,
    body_json: Option<serde_json::Value>,
) -> Option<Response> {
    if host_id == "local" {
        return None;
    }
    let entry = state.host_manager.get_host_entry(host_id)?;
    if entry.kind != HostKind::WrenchlerAgent {
        return None;
    }

    let base = entry.endpoint.trim_end_matches('/');
    let pq = uri.path_and_query().map(|p| p.as_str()).unwrap_or("/");
    let Ok(mut target_url) = Url::parse(&format!("{base}{pq}")) else {
        return Some(json_err(StatusCode::BAD_GATEWAY, "Invalid agent endpoint URL"));
    };

    let kept_pairs: Vec<(String, String)> = target_url
        .query_pairs()
        .filter(|(k, _)| k != "hostId")
        .map(|(k, v)| (k.into_owned(), v.into_owned()))
        .collect();
    target_url.query_pairs_mut().clear().extend_pairs(kept_pairs);

    let req_method = reqwest::Method::from_bytes(method.as_str().as_bytes()).unwrap_or(reqwest::Method::GET);
    let mut builder = state
        .http_proxy
        .request(req_method, target_url)
        .header("Content-Type", "application/json");
    if let Some(tok) = entry.token {
        builder = builder.bearer_auth(tok);
    }
    if let Some(json_val) = body_json {
        builder = builder.json(&json_val);
    }

    match builder.send().await {
        Ok(upstream) => {
            let status = StatusCode::from_u16(upstream.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
            let text = upstream.text().await.unwrap_or_else(|_| "{}".into());
            let mut resp = Response::new(Body::from(text));
            *resp.status_mut() = status;
            resp.headers_mut().insert(
                header::CONTENT_TYPE,
                HeaderValue::from_static("application/json"),
            );
            Some(resp)
        }
        Err(err) => Some(json_err(StatusCode::BAD_GATEWAY, err.to_string())),
    }
}

/* ---------- Public Health & Auth ---------- */

async fn get_health(State(state): State<AppState>) -> Json<serde_json::Value> {
    let (connected, version) = tokio::join!(
        state.local_docker.is_connected(),
        state.local_docker.get_docker_version()
    );
    Json(serde_json::json!({
        "ok": true,
        "name": "wrenchler",
        "dockerConnected": connected,
        "dockerVersion": version,
        "cloudEnabled": false,
        "timestamp": Utc::now().timestamp_millis(),
    }))
}

async fn get_session(State(state): State<AppState>, headers: HeaderMap) -> Json<AuthSessionState> {
    let (sec, _) = state.config.get_security();
    let user = authenticated_user(&state, &headers);
    Json(AuthSessionState {
        auth_required: sec.auth_enabled,
        authenticated: !sec.auth_enabled || user.is_some(),
        username: user,
        enable_actions: sec.enable_actions,
        enable_shell: sec.enable_shell,
    })
}

#[derive(Deserialize)]
struct LoginReq {
    username: Option<String>,
    password: Option<String>,
}

async fn post_login(
    State(state): State<AppState>,
    Json(body): Json<LoginReq>,
) -> Response {
    let user = body.username.as_deref().unwrap_or("").trim();
    let pass = body.password.as_deref().unwrap_or("");
    if user.is_empty() || pass.is_empty() || !state.config.verify_credentials(user, pass) {
        return json_err(StatusCode::UNAUTHORIZED, "Invalid username or password");
    }
    let token = state.config.sign_session_token(user);
    let cookie_val = format!("{COOKIE_NAME}={token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=604800");
    let mut resp = Json(serde_json::json!({ "ok": true, "username": user })).into_response();
    if let Ok(hv) = HeaderValue::from_str(&cookie_val) {
        resp.headers_mut().insert(header::SET_COOKIE, hv);
    }
    resp
}

async fn post_logout() -> Response {
    let mut resp = Json(serde_json::json!({ "ok": true })).into_response();
    resp.headers_mut().insert(
        header::SET_COOKIE,
        HeaderValue::from_static("wrenchler_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0"),
    );
    resp
}

/* ---------- Protected Docker & Telemetry Endpoints ---------- */

async fn list_containers(
    State(state): State<AppState>,
    uri: Uri,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let host_id = extract_host_id(&q);
    if let Some(proxied) = maybe_proxy_agent(&state, Method::GET, &uri, &host_id, None).await {
        return proxied;
    }
    let svc = state.host_manager.get_docker_service(&host_id);
    let (connected, containers) = svc.list_containers().await;
    Json(serde_json::json!({ "dockerConnected": connected, "containers": containers })).into_response()
}

async fn get_container_updates(
    State(state): State<AppState>,
    uri: Uri,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let host_id = extract_host_id(&q);
    if let Some(proxied) = maybe_proxy_agent(&state, Method::GET, &uri, &host_id, None).await {
        return proxied;
    }
    let force = q.get("refresh").map(|v| v == "1" || v == "true").unwrap_or(false);
    let svc = state.host_manager.get_docker_service(&host_id);
    let updates = svc.check_container_updates(force).await;
    Json(serde_json::json!({ "updates": updates })).into_response()
}

async fn get_container_detail(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    uri: Uri,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let host_id = extract_host_id(&q);
    if let Some(proxied) = maybe_proxy_agent(&state, Method::GET, &uri, &host_id, None).await {
        return proxied;
    }
    let svc = state.host_manager.get_docker_service(&host_id);
    let (connected, detail) = svc.get_container_detail(&id, true).await;
    if detail.is_none() {
        return json_err(StatusCode::NOT_FOUND, "Container not found");
    }
    Json(serde_json::json!({ "dockerConnected": connected, "detail": detail })).into_response()
}

async fn get_container_logs_range(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    uri: Uri,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let host_id = extract_host_id(&q);
    if let Some(proxied) = maybe_proxy_agent(&state, Method::GET, &uri, &host_id, None).await {
        return proxied;
    }
    let since = q.get("since").and_then(|s| s.parse::<i64>().ok());
    let until = q.get("until").and_then(|s| s.parse::<i64>().ok());
    let tail = q.get("tail").and_then(|s| s.parse::<usize>().ok());
    let svc = state.host_manager.get_docker_service(&host_id);
    let entries = svc.get_logs_range(&id, since, until, tail).await;
    Json(serde_json::json!({ "entries": entries })).into_response()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SqlReq {
    query: Option<String>,
    container_ids: Option<Vec<String>>,
    tail_per_container: Option<usize>,
}

async fn post_sql_logs(
    State(state): State<AppState>,
    uri: Uri,
    Query(q): Query<HashMap<String, String>>,
    Json(body): Json<SqlReq>,
) -> Response {
    let host_id = extract_host_id(&q);
    let body_json = serde_json::json!({
        "query": body.query,
        "containerIds": body.container_ids,
        "tailPerContainer": body.tail_per_container,
    });
    if let Some(proxied) =
        maybe_proxy_agent(&state, Method::POST, &uri, &host_id, Some(body_json)).await
    {
        return proxied;
    }
    let query_str = body.query.as_deref().unwrap_or("").trim();
    if query_str.is_empty() {
        return json_err(StatusCode::BAD_REQUEST, "SQL query is required");
    }

    let svc = state.host_manager.get_docker_service(&host_id);
    let mut target_ids: Vec<String> = body
        .container_ids
        .unwrap_or_default()
        .into_iter()
        .filter(|s| !s.is_empty())
        .collect();
    if target_ids.is_empty() {
        let (_, list) = svc.list_containers().await;
        target_ids = list.into_iter().map(|c| c.id).collect();
    }
    let tail = body.tail_per_container.unwrap_or(120).clamp(40, 500);
    let logs = svc.get_recent_logs_multi(&target_ids, tail).await;
    match run_log_sql_query(&logs, query_str) {
        Ok(res) => Json(res).into_response(),
        Err(msg) => json_err(StatusCode::BAD_REQUEST, msg),
    }
}

async fn get_single_update_status(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    uri: Uri,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let host_id = extract_host_id(&q);
    if let Some(proxied) = maybe_proxy_agent(&state, Method::GET, &uri, &host_id, None).await {
        return proxied;
    }
    let svc = state.host_manager.get_docker_service(&host_id);
    match svc.check_single_container_update(&id, true).await {
        Ok(res) => Json(res).into_response(),
        Err(err) => json_err(StatusCode::INTERNAL_SERVER_ERROR, err),
    }
}

async fn post_update_container(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    uri: Uri,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    if !state.config.get_security().0.enable_actions {
        return json_err(
            StatusCode::FORBIDDEN,
            "Container actions are disabled in Security settings",
        );
    }
    let host_id = extract_host_id(&q);
    if let Some(proxied) = maybe_proxy_agent(&state, Method::POST, &uri, &host_id, Some(serde_json::json!({}))).await {
        return proxied;
    }
    let svc = state.host_manager.get_docker_service(&host_id);
    let (_, detail_before) = svc.get_container_detail(&id, false).await;
    let c_name = detail_before
        .map(|d| d.summary.name)
        .unwrap_or_else(|| id.clone());

    match svc.update_container(&id).await {
        Ok(res) => {
            let img = res
                .get("image")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            state.alert_engine.notify_container_updated(&c_name, &img).await;
            Json(res).into_response()
        }
        Err(err) => json_err(StatusCode::INTERNAL_SERVER_ERROR, err),
    }
}

#[derive(Deserialize)]
struct ExecReq {
    command: Option<String>,
}

async fn post_container_exec(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    uri: Uri,
    Query(q): Query<HashMap<String, String>>,
    Json(body): Json<ExecReq>,
) -> Response {
    if !state.config.get_security().0.enable_shell {
        return json_err(
            StatusCode::FORBIDDEN,
            "Container shell is disabled in Security settings",
        );
    }
    let cmd = body.command.as_deref().unwrap_or("").trim();
    if cmd.is_empty() {
        return json_err(StatusCode::BAD_REQUEST, "Command is required");
    }
    let host_id = extract_host_id(&q);
    if let Some(proxied) = maybe_proxy_agent(
        &state,
        Method::POST,
        &uri,
        &host_id,
        Some(serde_json::json!({ "command": cmd })),
    )
    .await
    {
        return proxied;
    }
    let svc = state.host_manager.get_docker_service(&host_id);
    match svc.exec_command(&id, cmd).await {
        Ok((output, exit_code)) => {
            Json(serde_json::json!({ "output": output, "exitCode": exit_code })).into_response()
        }
        Err(err) => json_err(StatusCode::INTERNAL_SERVER_ERROR, err),
    }
}

async fn post_container_action(
    State(state): State<AppState>,
    AxumPath((id, action)): AxumPath<(String, String)>,
    uri: Uri,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    if !state.config.get_security().0.enable_actions {
        return json_err(
            StatusCode::FORBIDDEN,
            "Container lifecycle actions are disabled in Security settings",
        );
    }
    if action != "start" && action != "stop" && action != "restart" {
        return json_err(StatusCode::BAD_REQUEST, "Unsupported action");
    }
    let host_id = extract_host_id(&q);
    if let Some(proxied) = maybe_proxy_agent(
        &state,
        Method::POST,
        &uri,
        &host_id,
        Some(serde_json::json!({})),
    )
    .await
    {
        return proxied;
    }
    let svc = state.host_manager.get_docker_service(&host_id);
    match svc.perform_action(&id, &action).await {
        Ok((connected, detail)) => {
            if detail.is_none() {
                json_err(StatusCode::NOT_FOUND, "Container not found")
            } else {
                Json(serde_json::json!({ "dockerConnected": connected, "detail": detail }))
                    .into_response()
            }
        }
        Err(err) => json_err(StatusCode::INTERNAL_SERVER_ERROR, err),
    }
}

async fn get_networks_map(
    State(state): State<AppState>,
    uri: Uri,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let host_id = extract_host_id(&q);
    if let Some(proxied) = maybe_proxy_agent(&state, Method::GET, &uri, &host_id, None).await {
        return proxied;
    }
    let svc = state.host_manager.get_docker_service(&host_id);
    Json(svc.get_network_map().await).into_response()
}

async fn get_device_telemetry(
    State(state): State<AppState>,
    uri: Uri,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let host_id = extract_host_id(&q);
    if let Some(proxied) = maybe_proxy_agent(&state, Method::GET, &uri, &host_id, None).await {
        return proxied;
    }
    let mut telemetry = state.device_monitor.get_latest();
    telemetry.host.docker_version = state.local_docker.get_docker_version().await;
    Json(telemetry).into_response()
}

async fn get_docker_df(
    State(state): State<AppState>,
    uri: Uri,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let host_id = extract_host_id(&q);
    if let Some(proxied) = maybe_proxy_agent(&state, Method::GET, &uri, &host_id, None).await {
        return proxied;
    }
    let svc = state.host_manager.get_docker_service(&host_id);
    Json(svc.get_disk_usage_report().await).into_response()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PruneReq {
    target: Option<String>,
    item_id: Option<String>,
}

async fn post_docker_prune(
    State(state): State<AppState>,
    uri: Uri,
    Query(q): Query<HashMap<String, String>>,
    Json(body): Json<PruneReq>,
) -> Response {
    if !state.config.get_security().0.enable_actions {
        return json_err(
            StatusCode::FORBIDDEN,
            "Prune actions are disabled in Security settings",
        );
    }
    let target = body.target.as_deref().unwrap_or("");
    if !matches!(
        target,
        "all" | "dangling_images" | "images" | "containers" | "volumes" | "build_cache"
    ) {
        return json_err(StatusCode::BAD_REQUEST, "Invalid prune target");
    }
    let host_id = extract_host_id(&q);
    if let Some(proxied) = maybe_proxy_agent(
        &state,
        Method::POST,
        &uri,
        &host_id,
        Some(serde_json::json!({ "target": target, "itemId": body.item_id })),
    )
    .await
    {
        return proxied;
    }
    let svc = state.host_manager.get_docker_service(&host_id);
    match svc.prune_storage(target, body.item_id.as_deref()).await {
        Ok((reclaimed_bytes, deleted_count)) => Json(serde_json::json!({
            "reclaimedBytes": reclaimed_bytes,
            "deletedCount": deleted_count
        }))
        .into_response(),
        Err(err) => json_err(StatusCode::INTERNAL_SERVER_ERROR, err),
    }
}

/* ---------- Config, Schedules, Hosts, Alerts ---------- */

async fn get_config(State(state): State<AppState>) -> Json<serde_json::Value> {
    let cfg = state.config.get_public_config();
    let (_, has_pw) = state.config.get_security();
    let mut val = serde_json::to_value(cfg).unwrap_or_default();
    if let Some(obj) = val.as_object_mut() {
        obj.insert("hasPassword".into(), serde_json::Value::Bool(has_pw));
    }
    Json(val)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SecurityPatch {
    auth_enabled: Option<bool>,
    username: Option<String>,
    password: Option<String>,
    enable_actions: Option<bool>,
    enable_shell: Option<bool>,
}

async fn put_security(
    State(state): State<AppState>,
    Json(patch): Json<SecurityPatch>,
) -> Response {
    match state.config.update_security(
        patch.auth_enabled,
        patch.username,
        patch.password,
        patch.enable_actions,
        patch.enable_shell,
    ) {
        Ok((security, has_pw)) => Json(serde_json::json!({
            "security": security,
            "hasPassword": has_pw
        }))
        .into_response(),
        Err(err) => json_err(StatusCode::BAD_REQUEST, err),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PruneSchedPatch {
    enabled: Option<bool>,
    cadence: Option<ScheduleCadence>,
    hour: Option<u32>,
    include_dangling_images: Option<bool>,
    include_stopped_containers: Option<bool>,
    include_build_cache: Option<bool>,
}

async fn put_prune_schedule(
    State(state): State<AppState>,
    Json(p): Json<PruneSchedPatch>,
) -> Json<serde_json::Value> {
    let updated = state.config.update_prune_schedule(
        p.enabled,
        p.cadence,
        p.hour,
        p.include_dangling_images,
        p.include_stopped_containers,
        p.include_build_cache,
        None,
        None,
    );
    Json(serde_json::to_value(updated).unwrap_or_default())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpdateSchedPatch {
    enabled: Option<bool>,
    cadence: Option<ScheduleCadence>,
    hour: Option<u32>,
    scope: Option<UpdateScope>,
}

async fn put_update_schedule(
    State(state): State<AppState>,
    Json(p): Json<UpdateSchedPatch>,
) -> Json<serde_json::Value> {
    let updated = state
        .config
        .update_update_schedule(p.enabled, p.cadence, p.hour, p.scope, None, None);
    Json(serde_json::to_value(updated).unwrap_or_default())
}

async fn post_prune_now(State(state): State<AppState>) -> Json<serde_json::Value> {
    let (reclaimed, deleted) = state.scheduler.run_prune_now().await;
    Json(serde_json::json!({ "reclaimedBytes": reclaimed, "deletedCount": deleted }))
}

async fn post_update_now(State(state): State<AppState>) -> Json<serde_json::Value> {
    let (updated, checked) = state.scheduler.run_updates_now().await;
    Json(serde_json::json!({ "updatedCount": updated, "checkedCount": checked }))
}

async fn get_hosts(State(state): State<AppState>) -> Json<serde_json::Value> {
    let hosts = state.host_manager.list_host_statuses().await;
    Json(serde_json::json!({ "hosts": hosts }))
}

#[derive(Deserialize)]
struct AddHostReq {
    name: Option<String>,
    kind: Option<HostKind>,
    endpoint: Option<String>,
    token: Option<String>,
}

async fn post_host(State(state): State<AppState>, Json(body): Json<AddHostReq>) -> Response {
    let name = body.name.as_deref().unwrap_or("").trim();
    let endpoint = body.endpoint.as_deref().unwrap_or("").trim();
    let kind = body.kind;
    if name.is_empty()
        || endpoint.is_empty()
        || !matches!(kind, Some(HostKind::DockerTcp | HostKind::WrenchlerAgent))
    {
        return json_err(
            StatusCode::BAD_REQUEST,
            "Name, endpoint, and valid host kind are required",
        );
    }
    let created = state.config.add_host(
        name.to_string(),
        kind.unwrap(),
        endpoint.to_string(),
        body.token.filter(|s| !s.trim().is_empty()),
    );
    Json(created).into_response()
}

async fn delete_host(State(state): State<AppState>, AxumPath(id): AxumPath<String>) -> Response {
    match state.config.remove_host(&id) {
        Ok(ok) => {
            state.host_manager.remove_cached_host(&id);
            Json(serde_json::json!({ "ok": ok })).into_response()
        }
        Err(err) => json_err(StatusCode::BAD_REQUEST, err),
    }
}

async fn get_alerts(State(state): State<AppState>) -> Json<serde_json::Value> {
    let (events, unread) = state.alert_engine.get_history();
    Json(serde_json::json!({
        "rules": state.config.get_alerts(),
        "destinations": state.config.get_destinations(),
        "events": events,
        "unreadCount": unread,
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpsertAlertReq {
    id: Option<String>,
    name: Option<String>,
    kind: Option<AlertKind>,
    enabled: Option<bool>,
    container_filter: Option<String>,
    expression: Option<String>,
    window_seconds: Option<u64>,
    cooldown_seconds: Option<u64>,
}

async fn post_alert(State(state): State<AppState>, Json(b): Json<UpsertAlertReq>) -> Response {
    let name = b.name.as_deref().unwrap_or("").trim();
    let expr = b.expression.as_deref().unwrap_or("").trim();
    let Some(kind) = b.kind else {
        return json_err(StatusCode::BAD_REQUEST, "name, kind, and expression are required");
    };
    if name.is_empty() || expr.is_empty() {
        return json_err(StatusCode::BAD_REQUEST, "name, kind, and expression are required");
    }
    let created = state.config.upsert_alert(
        b.id,
        name.to_string(),
        kind,
        b.enabled,
        b.container_filter,
        expr.to_string(),
        b.window_seconds,
        b.cooldown_seconds,
    );
    Json(created).into_response()
}

#[derive(Deserialize)]
struct ToggleAlertReq {
    enabled: Option<bool>,
}

async fn patch_alert(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Json(b): Json<ToggleAlertReq>,
) -> Response {
    let Some(enabled) = b.enabled else {
        return json_err(StatusCode::BAD_REQUEST, "enabled boolean is required");
    };
    match state.config.toggle_alert(&id, enabled) {
        Some(rule) => Json(rule).into_response(),
        None => json_err(StatusCode::NOT_FOUND, "Alert rule not found"),
    }
}

async fn delete_alert(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
) -> Json<serde_json::Value> {
    Json(serde_json::json!({ "ok": state.config.delete_alert(&id) }))
}

async fn post_alerts_read(State(state): State<AppState>) -> Json<serde_json::Value> {
    state.alert_engine.mark_read();
    Json(serde_json::json!({ "ok": true }))
}

#[derive(Deserialize)]
struct AddDestReq {
    name: Option<String>,
    kind: Option<DestinationKind>,
    url: Option<String>,
    enabled: Option<bool>,
}

async fn post_destination(State(state): State<AppState>, Json(b): Json<AddDestReq>) -> Response {
    let name = b.name.as_deref().unwrap_or("").trim();
    let url = b.url.as_deref().unwrap_or("").trim();
    let Some(kind) = b.kind else {
        return json_err(StatusCode::BAD_REQUEST, "name, kind, and url are required");
    };
    if name.is_empty() || url.is_empty() {
        return json_err(StatusCode::BAD_REQUEST, "name, kind, and url are required");
    }
    Json(
        state
            .config
            .add_destination(name.to_string(), kind, url.to_string(), b.enabled.unwrap_or(true)),
    )
    .into_response()
}

async fn post_test_destination(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
) -> Response {
    let dest = state
        .config
        .get_destinations()
        .into_iter()
        .find(|d| d.id == id);
    let Some(dest) = dest else {
        return json_err(StatusCode::NOT_FOUND, "Destination not found");
    };
    match state.alert_engine.test_destination(&dest).await {
        Ok(()) => Json(serde_json::json!({ "ok": true })).into_response(),
        Err(e) => Json(serde_json::json!({ "ok": false, "error": e })).into_response(),
    }
}

async fn delete_destination(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
) -> Json<serde_json::Value> {
    Json(serde_json::json!({ "ok": state.config.delete_destination(&id) }))
}

/* ---------- WebSockets: /ws/logs & /ws/terminal ---------- */

async fn ws_logs_handler(
    ws: WebSocketUpgrade,
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    if state.config.get_security().0.auth_enabled && authenticated_user(&state, &headers).is_none()
    {
        return json_err(StatusCode::UNAUTHORIZED, "Authentication required");
    }
    let ids: Vec<String> = q
        .get("ids")
        .map(|s| {
            s.split(',')
                .map(str::trim)
                .filter(|x| !x.is_empty())
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    let tail: usize = q
        .get("tail")
        .and_then(|s| s.parse::<usize>().ok())
        .unwrap_or(120)
        .clamp(20, 500);
    let host_id = extract_host_id(&q);

    ws.on_upgrade(move |socket| handle_logs_ws(socket, state, ids, tail, host_id))
}

async fn handle_logs_ws(
    socket: WebSocket,
    state: AppState,
    ids: Vec<String>,
    tail: usize,
    host_id: String,
) {
    let (mut ws_tx, mut ws_rx) = socket.split();
    if ids.is_empty() {
        let _ = ws_tx
            .send(Message::Text(
                serde_json::json!({ "type": "error", "message": "Missing container ids query param" })
                    .to_string()
                    .into(),
            ))
            .await;
        return;
    }

    let svc = state.host_manager.get_docker_service(&host_id);
    let (tx, mut rx) = tokio::sync::mpsc::channel::<String>(256);

    let mut handles = Vec::new();
    for id in ids {
        let tx_clone = tx.clone();
        let svc_clone = Arc::clone(&svc);
        let alert_clone = Arc::clone(&state.alert_engine);
        let h = tokio::spawn(async move {
            if !svc_clone.probe_docker().await {
                let _ = tx_clone
                    .send(
                        serde_json::json!({ "type": "error", "message": "Docker daemon is not connected" })
                            .to_string(),
                    )
                    .await;
                return;
            }
            let c_name = svc_clone
                .client()
                .inspect_container(&id, None)
                .await
                .ok()
                .and_then(|i| i.name)
                .map(|s| s.trim_start_matches('/').to_string())
                .unwrap_or_else(|| id.chars().take(12).collect());

            let mut stream = svc_clone.client().logs(
                &id,
                Some(LogsOptions::<String> {
                    follow: true,
                    stdout: true,
                    stderr: true,
                    timestamps: true,
                    tail: tail.to_string(),
                    ..Default::default()
                }),
            );

            while let Some(item) = stream.next().await {
                match item {
                    Ok(chunk) => {
                        let (log_stream, bytes) = match chunk {
                            LogOutput::StdErr { message } => (LogStream::Stderr, message),
                            LogOutput::StdOut { message }
                            | LogOutput::Console { message }
                            | LogOutput::StdIn { message } => (LogStream::Stdout, message),
                        };
                        let text = String::from_utf8_lossy(&bytes);
                        for line in text.lines() {
                            if line.trim().is_empty() {
                                continue;
                            }
                            let entry = parse_raw_log_line(&id, &c_name, line, log_stream);
                            alert_clone.evaluate_log_entry(&entry).await;
                            let payload = serde_json::json!({ "type": "log", "entry": entry }).to_string();
                            if tx_clone.send(payload).await.is_err() {
                                return;
                            }
                        }
                    }
                    Err(e) => {
                        let _ = tx_clone
                            .send(serde_json::json!({ "type": "error", "message": e.to_string() }).to_string())
                            .await;
                        break;
                    }
                }
            }
        });
        handles.push(h);
    }
    drop(tx);

    loop {
        tokio::select! {
            maybe_msg = rx.recv() => {
                match maybe_msg {
                    Some(msg) => {
                        if ws_tx.send(Message::Text(msg.into())).await.is_err() {
                            break;
                        }
                    }
                    None => break,
                }
            }
            incoming = ws_rx.next() => {
                if incoming.is_none() {
                    break;
                }
            }
        }
    }

    for h in handles {
        h.abort();
    }
}

async fn ws_terminal_handler(
    ws: WebSocketUpgrade,
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let (sec, _) = state.config.get_security();
    if sec.auth_enabled && authenticated_user(&state, &headers).is_none() {
        return json_err(StatusCode::UNAUTHORIZED, "Authentication required");
    }
    let id = q.get("id").map(|s| s.trim().to_string()).unwrap_or_default();
    let host_id = extract_host_id(&q);
    let mode = if q.get("mode").map(String::as_str) == Some("attach") {
        "attach".to_string()
    } else {
        "shell".to_string()
    };
    let shell_cmd = q
        .get("shell")
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "/bin/sh".into());

    ws.on_upgrade(move |socket| handle_terminal_ws(socket, state, id, host_id, mode, shell_cmd))
}

#[derive(Deserialize)]
struct TermClientMsg {
    #[serde(rename = "type")]
    msg_type: String,
    data: Option<String>,
    cols: Option<u16>,
    rows: Option<u16>,
}

async fn handle_terminal_ws(
    socket: WebSocket,
    state: AppState,
    container_id: String,
    host_id: String,
    mode: String,
    shell_cmd: String,
) {
    let (mut ws_tx, mut ws_rx) = socket.split();

    if !state.config.get_security().0.enable_shell {
        let _ = ws_tx
            .send(Message::Text(
                serde_json::json!({
                    "type": "error",
                    "message": "Container shell is disabled in Security settings"
                })
                .to_string()
                .into(),
            ))
            .await;
        return;
    }

    if container_id.is_empty() {
        let _ = ws_tx
            .send(Message::Text(
                serde_json::json!({ "type": "error", "message": "Missing container id" })
                    .to_string()
                    .into(),
            ))
            .await;
        return;
    }

    let svc = state.host_manager.get_docker_service(&host_id);
    let mut session = match svc.open_pty_session(&container_id, &mode, &shell_cmd).await {
        Ok(s) => s,
        Err(err) => {
            let _ = ws_tx
                .send(Message::Text(
                    serde_json::json!({ "type": "error", "message": err })
                        .to_string()
                        .into(),
                ))
                .await;
            return;
        }
    };

    let _ = ws_tx
        .send(Message::Text(
            serde_json::json!({ "type": "ready", "mode": mode })
                .to_string()
                .into(),
        ))
        .await;

    loop {
        tokio::select! {
            chunk_opt = session.output.next() => {
                match chunk_opt {
                    Some(Ok(chunk)) => {
                        let bytes = match chunk {
                            LogOutput::StdOut { message }
                            | LogOutput::StdErr { message }
                            | LogOutput::Console { message }
                            | LogOutput::StdIn { message } => message,
                        };
                        let text = String::from_utf8_lossy(&bytes);
                        let msg = serde_json::json!({ "type": "data", "data": text }).to_string();
                        if ws_tx.send(Message::Text(msg.into())).await.is_err() {
                            break;
                        }
                    }
                    Some(Err(err)) => {
                        let _ = ws_tx
                            .send(Message::Text(
                                serde_json::json!({ "type": "error", "message": err.to_string() })
                                    .to_string()
                                    .into(),
                            ))
                            .await;
                        break;
                    }
                    None => {
                        let _ = ws_tx
                            .send(Message::Text(
                                serde_json::json!({ "type": "exit" }).to_string().into(),
                            ))
                            .await;
                        break;
                    }
                }
            }
            ws_msg = ws_rx.next() => {
                match ws_msg {
                    Some(Ok(Message::Text(txt))) => {
                        if let Ok(parsed) = serde_json::from_str::<TermClientMsg>(&txt) {
                            if parsed.msg_type == "input" {
                                if let Some(data) = parsed.data {
                                    let _ = session.input.write_all(data.as_bytes()).await;
                                    let _ = session.input.flush().await;
                                }
                            } else if parsed.msg_type == "resize" {
                                if let (Some(c), Some(r)) = (parsed.cols, parsed.rows) {
                                    session.resizer.resize(c, r).await;
                                }
                            }
                        }
                    }
                    Some(Ok(Message::Close(_))) | None => break,
                    _ => {}
                }
            }
        }
    }
}

fn resolve_web_dist() -> Option<PathBuf> {
    if let Ok(env_path) = std::env::var("WRENCHLER_WEB_DIST") {
        let p = PathBuf::from(env_path);
        if p.join("index.html").exists() {
            return Some(p);
        }
    }
    for candidate in ["./web/dist", "../web/dist", "../../web/dist", "/app/web/dist"] {
        let p = PathBuf::from(candidate);
        if p.join("index.html").exists() {
            return Some(p);
        }
    }
    None
}

#[tokio::main]
async fn main() {
    let port: u16 = std::env::var("PORT")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(8080);

    let config = Arc::new(ConfigStore::new(None));
    let local_docker = Arc::new(DockerService::connect_local());
    let host_manager = Arc::new(HostManager::new(
        Arc::clone(&config),
        Arc::clone(&local_docker),
    ));
    let device_monitor = DeviceMonitor::new();
    let alert_engine = AlertEngine::new(
        Arc::clone(&config),
        Arc::clone(&local_docker),
        Arc::clone(&device_monitor),
    );
    let scheduler = MaintenanceScheduler::new(
        Arc::clone(&config),
        Arc::clone(&local_docker),
        Arc::clone(&alert_engine),
    );
    let http_proxy = reqwest::Client::builder()
        .timeout(Duration::from_secs(12))
        .build()
        .unwrap_or_else(|_| reqwest::Client::new());

    let state = AppState {
        config,
        local_docker,
        host_manager,
        device_monitor,
        alert_engine,
        scheduler,
        http_proxy,
    };

    let protected_api = Router::new()
        .route("/containers", get(list_containers))
        .route("/containers/updates", get(get_container_updates))
        .route("/containers/{id}", get(get_container_detail))
        .route("/containers/{id}/logs", get(get_container_logs_range))
        .route("/containers/{id}/update-status", get(get_single_update_status))
        .route("/containers/{id}/update", post(post_update_container))
        .route("/containers/{id}/exec", post(post_container_exec))
        .route("/containers/{id}/{action}", post(post_container_action))
        .route("/logs/sql", post(post_sql_logs))
        .route("/networks/map", get(get_networks_map))
        .route("/device/telemetry", get(get_device_telemetry))
        .route("/docker/df", get(get_docker_df))
        .route("/docker/prune", post(post_docker_prune))
        .route("/config", get(get_config))
        .route("/config/security", put(put_security))
        .route("/config/prune-schedule", put(put_prune_schedule))
        .route("/config/update-schedule", put(put_update_schedule))
        .route("/schedules/prune-now", post(post_prune_now))
        .route("/schedules/update-now", post(post_update_now))
        .route("/hosts", get(get_hosts).post(post_host))
        .route("/hosts/{id}", delete(delete_host))
        .route("/alerts", get(get_alerts).post(post_alert))
        .route("/alerts/read", post(post_alerts_read))
        .route("/alerts/{id}", patch(patch_alert).delete(delete_alert))
        .route("/destinations", post(post_destination))
        .route("/destinations/{id}/test", post(post_test_destination))
        .route("/destinations/{id}", delete(delete_destination))
        .route_layer(middleware::from_fn_with_state(
            state.clone(),
            require_auth_middleware,
        ));

    let mut app = Router::new()
        .route("/api/health", get(get_health))
        .route("/api/auth/session", get(get_session))
        .route("/api/auth/login", post(post_login))
        .route("/api/auth/logout", post(post_logout))
        .nest("/api", protected_api)
        .route("/ws/logs", get(ws_logs_handler))
        .route("/ws/terminal", get(ws_terminal_handler))
        .with_state(state);

    if let Some(web_dist) = resolve_web_dist() {
        let index_file = web_dist.join("index.html");
        app = app.fallback_service(ServeDir::new(web_dist).not_found_service(ServeFile::new(index_file)));
    }

    let addr = format!("0.0.0.0:{port}");
    let listener = tokio::net::TcpListener::bind(&addr)
        .await
        .expect("bind listening port");
    println!("Wrenchler Rust API listening on http://127.0.0.1:{port}");
    axum::serve(listener, app)
        .with_graceful_shutdown(async {
            let _ = tokio::signal::ctrl_c().await;
        })
        .await
        .expect("serve axum");
}
