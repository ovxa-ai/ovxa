//! Protocol between browser workers and the control plane.
//!
//! Workers have no database, storage or verification credentials. They get a
//! session, do it, and send back what they saw.

use axum::Json;
use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use ovxa_core::agent::{AdapterKind, AgentConfig};
use ovxa_core::evaluation::Termination;
use ovxa_core::outcome::AgentReport;
use ovxa_core::scenario::{Constraints, Task};
use ovxa_storage::artifacts::ArtifactStore;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use sqlx::types::Json as Db;
use utoipa::{IntoParams, ToSchema};
use utoipa_axum::router::OpenApiRouter;
use utoipa_axum::routes;
use uuid::Uuid;

use crate::AppState;
use crate::applications::Sandbox;
use crate::auth::Worker;
use crate::error::{ApiError, ApiResult, ErrorBody};
use crate::live::{LiveEvent, LiveKind, publish};
use crate::scheduler::{self, Completion, LEASE_SECONDS, LeasedSession};

const LEASE_HEADER: &str = "x-lease-token";
const MAX_ARTIFACT_BYTES: usize = 100 * 1024 * 1024;
const MAX_EVENTS_PER_SESSION: i64 = 10_000;

pub fn router() -> OpenApiRouter<AppState> {
    let upload = OpenApiRouter::new()
        .routes(routes!(upload_artifact))
        .layer(DefaultBodyLimit::max(MAX_ARTIFACT_BYTES));
    OpenApiRouter::new()
        .routes(routes!(claim))
        .routes(routes!(started))
        .routes(routes!(heartbeat))
        .routes(routes!(events))
        .routes(routes!(complete))
        .merge(upload)
}

#[derive(Deserialize, ToSchema)]
struct ClaimRequest {
    /// Stable name of the worker process.
    worker_id: String,
    browsers: Vec<String>,
    capacity: i32,
    version: String,
}

/// Everything a worker is told about a session. Injected faults, assertions
/// and the verification address are left out on purpose.
#[derive(Serialize, ToSchema)]
struct Assignment {
    session_id: Uuid,
    /// Send as `x-lease-token` with every message about this session.
    lease_token: Uuid,
    lease_seconds: i64,
    attempt: i32,
    browser: String,
    /// The only origin the browser may contact.
    site_url: String,
    sandbox: Sandbox,
    objective: String,
    task: Task,
    constraints: Constraints,
    maximum_steps: i32,
    timeout_seconds: u32,
    adapter: AdapterKind,
    agent_config: AgentConfig,
}

fn lease(headers: &HeaderMap) -> ApiResult<Uuid> {
    headers
        .get(LEASE_HEADER)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| Uuid::parse_str(v).ok())
        .ok_or_else(|| ApiError::invalid("x-lease-token must be a UUID"))
}

/// Ask for a session to execute.
#[utoipa::path(post, path = "/claim", tag = "Worker protocol", request_body = ClaimRequest,
    responses((status = 200, body = Assignment), (status = 204, description = "Nothing to do"), (status = 401, body = ErrorBody)))]
async fn claim(
    State(state): State<AppState>,
    _worker: Worker,
    Json(body): Json<ClaimRequest>,
) -> ApiResult<Result<Json<Assignment>, StatusCode>> {
    sqlx::query(
        "INSERT INTO workers (id, browsers, capacity, version) VALUES ($1, $2, $3, $4)
         ON CONFLICT (id) DO UPDATE SET browsers = $2, capacity = $3, version = $4, last_seen_at = now()",
    )
    .bind(&body.worker_id)
    .bind(&body.browsers)
    .bind(body.capacity)
    .bind(&body.version)
    .execute(state.db.system())
    .await?;
    let Some(job) = scheduler::claim(&state, &body.worker_id, &body.browsers).await? else {
        return Ok(Err(StatusCode::NO_CONTENT));
    };
    let site_url = state
        .applications
        .get(&job.application)
        .map_err(|e| ApiError::Internal(e.to_string()))?
        .site_url
        .clone();
    let (adapter, config): (String, Db<AgentConfig>) = sqlx::query_as(
        "SELECT a.adapter, v.config FROM agent_versions v JOIN agents a ON a.id = v.agent_id WHERE v.id = $1",
    )
    .bind(job.agent_version_id)
    .fetch_one(state.db.system())
    .await?;
    Ok(Ok(Json(Assignment {
        session_id: job.session_id,
        lease_token: job.lease_token,
        lease_seconds: LEASE_SECONDS,
        attempt: job.attempt,
        browser: job.browser,
        site_url,
        sandbox: job.sandbox,
        objective: job.scenario.objective.trim().to_owned(),
        task: job.scenario.task,
        constraints: job.scenario.constraints,
        maximum_steps: job.scenario.execution.maximum_steps,
        timeout_seconds: job.scenario.execution.timeout_seconds,
        adapter: adapter.parse().map_err(|_| ApiError::Internal("unknown adapter".into()))?,
        agent_config: config.0,
    })))
}

#[derive(Deserialize, ToSchema)]
struct Started {
    browser_version: String,
    viewport: String,
}

/// The browser is open and the agent is about to act.
#[utoipa::path(post, path = "/sessions/{id}/started", tag = "Worker protocol",
    params(("id" = Uuid, Path), ("x-lease-token" = Uuid, Header)), request_body = Started,
    responses((status = 204), (status = 409, body = ErrorBody)))]
async fn started(
    State(state): State<AppState>,
    _worker: Worker,
    Path(id): Path<Uuid>,
    headers: HeaderMap,
    Json(body): Json<Started>,
) -> ApiResult<StatusCode> {
    let session = scheduler::leased_session(&state, id, lease(&headers)?).await?;
    scheduler::mark_running(&state, &session, &body.browser_version, &body.viewport).await?;
    Ok(StatusCode::NO_CONTENT)
}

/// Extend the lease. A 409 means: stop, the session is no longer yours.
#[utoipa::path(post, path = "/sessions/{id}/heartbeat", tag = "Worker protocol",
    params(("id" = Uuid, Path), ("x-lease-token" = Uuid, Header)),
    responses((status = 204), (status = 409, body = ErrorBody)))]
async fn heartbeat(
    State(state): State<AppState>,
    _worker: Worker,
    Path(id): Path<Uuid>,
    headers: HeaderMap,
) -> ApiResult<StatusCode> {
    scheduler::heartbeat(&state, id, lease(&headers)?).await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize, ToSchema)]
struct NewEvent {
    seq: i64,
    t_ms: i64,
    kind: String,
    name: String,
    #[serde(default)]
    #[schema(value_type = Object)]
    detail: Value,
}

#[derive(Deserialize, ToSchema)]
struct EventBatch {
    events: Vec<NewEvent>,
    /// Actions the agent has taken so far.
    steps: i32,
    current_step: Option<String>,
}

/// Append events. Sending the same `seq` again has no effect, so retries are safe.
#[utoipa::path(post, path = "/sessions/{id}/events", tag = "Worker protocol",
    params(("id" = Uuid, Path), ("x-lease-token" = Uuid, Header)), request_body = EventBatch,
    responses((status = 204), (status = 409, body = ErrorBody)))]
async fn events(
    State(state): State<AppState>,
    _worker: Worker,
    Path(id): Path<Uuid>,
    headers: HeaderMap,
    Json(body): Json<EventBatch>,
) -> ApiResult<StatusCode> {
    let session = scheduler::leased_session(&state, id, lease(&headers)?).await?;
    if body.events.iter().any(|e| !(0..MAX_EVENTS_PER_SESSION).contains(&e.seq)) {
        return Err(ApiError::invalid("The session has too many events."));
    }
    let mut tx = state.db.system().begin().await?;
    for event in &body.events {
        sqlx::query(
            "INSERT INTO session_events (org_id, session_id, seq, t_ms, kind, name, detail)
             VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (session_id, seq) DO NOTHING",
        )
        .bind(session.org_id)
        .bind(id)
        .bind(event.seq)
        .bind(event.t_ms)
        .bind(&event.kind)
        .bind(&event.name)
        .bind(&event.detail)
        .execute(&mut *tx)
        .await?;
    }
    sqlx::query("UPDATE sessions SET steps = greatest(steps, $2), current_step = coalesce($3, current_step) WHERE id = $1")
        .bind(id)
        .bind(body.steps)
        .bind(&body.current_step)
        .execute(&mut *tx)
        .await?;
    publish(&mut *tx, &session_event(&session)).await?;
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

fn session_event(session: &LeasedSession) -> LiveEvent {
    LiveEvent {
        kind: LiveKind::Session,
        org_id: session.org_id,
        run_id: session.run_id,
        session_id: Some(session.session_id),
    }
}

#[derive(Deserialize, IntoParams)]
#[into_params(parameter_in = Query)]
struct ArtifactInfo {
    event_seq: Option<i64>,
    t_ms: Option<i64>,
}

/// The name decides kind and content type, so a worker cannot store, for
/// example, an HTML page that the API would later serve.
fn classify(name: &str) -> Option<(&'static str, &'static str)> {
    let (stem, extension) = name.rsplit_once('.')?;
    let safe =
        !stem.is_empty() && name.len() <= 80 && stem.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-');
    match extension {
        _ if !safe => None,
        "jpg" => Some(("screenshot", "image/jpeg")),
        "webm" => Some(("video", "video/webm")),
        "zip" => Some(("trace", "application/zip")),
        _ => None,
    }
}

/// Upload a screenshot (`.jpg`), video (`.webm`) or Playwright trace (`.zip`).
#[utoipa::path(put, path = "/sessions/{id}/artifacts/{name}", tag = "Worker protocol",
    params(("id" = Uuid, Path), ("name" = String, Path), ("x-lease-token" = Uuid, Header), ArtifactInfo),
    request_body(content = [u8], content_type = "application/octet-stream"),
    responses((status = 204), (status = 409, body = ErrorBody), (status = 422, body = ErrorBody)))]
async fn upload_artifact(
    State(state): State<AppState>,
    _worker: Worker,
    Path((id, name)): Path<(Uuid, String)>,
    Query(info): Query<ArtifactInfo>,
    headers: HeaderMap,
    body: Bytes,
) -> ApiResult<StatusCode> {
    let session = scheduler::leased_session(&state, id, lease(&headers)?).await?;
    let (kind, content_type) = classify(&name).ok_or_else(|| {
        ApiError::invalid("Artifact names are letters, digits and hyphens plus .jpg, .webm or .zip.")
    })?;
    let key = ArtifactStore::key(session.org_id, id, &name);
    let sha256: String = Sha256::digest(&body).iter().map(|b| format!("{b:02x}")).collect();
    let size = body.len() as i64;
    state
        .artifacts
        .put(&key, body)
        .await
        .map_err(|e| ApiError::Unavailable(format!("artifact storage: {e}")))?;
    sqlx::query(
        "INSERT INTO session_artifacts (id, org_id, session_id, kind, name, content_type, size_bytes, sha256, storage_key, event_seq, t_ms)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         ON CONFLICT (session_id, name) DO UPDATE SET size_bytes = excluded.size_bytes, sha256 = excluded.sha256",
    )
    .bind(Uuid::now_v7())
    .bind(session.org_id)
    .bind(id)
    .bind(kind)
    .bind(&name)
    .bind(content_type)
    .bind(size)
    .bind(sha256)
    .bind(&key)
    .bind(info.event_seq)
    .bind(info.t_ms)
    .execute(state.db.system())
    .await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize, ToSchema)]
struct CompleteRequest {
    termination: Termination,
    /// Present only when `termination` is `reported`.
    report: Option<AgentReport>,
    error_message: Option<String>,
    duration_ms: i64,
    video_offset_ms: Option<i32>,
}

/// End the session. The control plane then reads the backend itself and evaluates.
#[utoipa::path(post, path = "/sessions/{id}/complete", tag = "Worker protocol",
    params(("id" = Uuid, Path), ("x-lease-token" = Uuid, Header)), request_body = CompleteRequest,
    responses((status = 204), (status = 409, body = ErrorBody), (status = 422, body = ErrorBody)))]
async fn complete(
    State(state): State<AppState>,
    _worker: Worker,
    Path(id): Path<Uuid>,
    headers: HeaderMap,
    Json(body): Json<CompleteRequest>,
) -> ApiResult<StatusCode> {
    if body.report.is_some() != (body.termination == Termination::Reported) {
        return Err(ApiError::invalid("A report is required exactly when the termination is \"reported\"."));
    }
    let token = lease(&headers)?;
    let session = scheduler::leased_session(&state, id, token).await?;
    let completion = Completion {
        termination: body.termination,
        report: body.report,
        error_message: body.error_message.map(|m| m.chars().take(2_000).collect()),
        duration_ms: body.duration_ms.max(0),
        video_offset_ms: body.video_offset_ms,
    };
    scheduler::complete(&state, &session, token, completion).await?;
    Ok(StatusCode::NO_CONTENT)
}

#[cfg(test)]
mod tests {
    use super::classify;

    #[test]
    fn artifact_names_are_restricted() {
        assert_eq!(classify("step-001.jpg"), Some(("screenshot", "image/jpeg")));
        for bad in ["../x.jpg", "a/b.zip", "page.html", ".jpg", "noextension", "a b.webm", "x\".jpg"] {
            assert_eq!(classify(bad), None, "{bad}");
        }
    }
}
