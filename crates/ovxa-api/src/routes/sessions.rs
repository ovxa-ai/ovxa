use std::collections::BTreeMap;

use axum::Json;
use axum::extract::{Path, Query, State};
use chrono::{DateTime, Utc};
use ovxa_core::evaluation::{AssertionResult, EvaluationStatus, Input, Termination, evaluate};
use ovxa_core::outcome::{AgentReport, BusinessState};
use ovxa_core::role::Permission;
use ovxa_core::scenario::ScenarioDefinition;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::types::Json as Db;
use sqlx::{FromRow, PgConnection};
use utoipa::{IntoParams, ToSchema};
use utoipa_axum::router::OpenApiRouter;
use utoipa_axum::routes;
use uuid::Uuid;

use super::artifacts::signed_path;
use super::{Page, Paging, const_str};
use crate::AppState;
use crate::auth::Principal;
use crate::error::{ApiError, ApiResult, ErrorBody};
use crate::scheduler::{action_index, insert_evaluation};

pub fn router() -> OpenApiRouter<AppState> {
    OpenApiRouter::new().routes(routes!(list_sessions)).routes(routes!(replay)).routes(routes!(reevaluate))
}

#[derive(Serialize, FromRow, ToSchema)]
struct SessionSummary {
    id: Uuid,
    run_id: Uuid,
    run_number: i32,
    experiment_id: Uuid,
    experiment_name: String,
    agent_version_id: Uuid,
    agent_name: String,
    agent_version: String,
    scenario_version_id: Uuid,
    scenario_name: String,
    browser: String,
    browser_version: Option<String>,
    repetition: i32,
    attempt: i32,
    /// `PROVISIONING`, `RUNNING`, `EVALUATING`, `FINISHED`, `ABANDONED` or `CANCELLED`
    state: String,
    current_step: Option<String>,
    steps: i32,
    /// Verdict, once there is one.
    #[schema(value_type = Option<EvaluationStatus>)]
    status: Option<String>,
    classification: Option<String>,
    claim_correct: Option<bool>,
    reported_outcome: Option<String>,
    duration_ms: Option<i64>,
    cost_micros: Option<i64>,
    created_at: DateTime<Utc>,
    started_at: Option<DateTime<Utc>>,
    timeout_seconds: i32,
    #[serde(skip)]
    #[schema(ignore)]
    preview_artifact_id: Option<Uuid>,
    /// Newest screenshot. Temporary link.
    #[sqlx(skip)]
    preview_url: Option<String>,
}

const SESSION: &str = "SELECT s.id, s.run_id, r.number AS run_number, r.experiment_id, e.name AS experiment_name,
    s.agent_version_id, a.name AS agent_name, av.version AS agent_version, s.scenario_version_id, sv.name AS scenario_name,
    s.browser, s.browser_version, j.repetition, s.attempt, s.state, s.current_step, s.steps, ev.status, ev.classification,
    ev.claim_correct, s.agent_report ->> 'outcome' AS reported_outcome, s.duration_ms,
    (SELECT sum(c.amount_micros)::bigint FROM cost_records c WHERE c.session_id = s.id) AS cost_micros,
    s.created_at, s.started_at, (sv.definition #>> '{execution,timeout_seconds}')::int AS timeout_seconds,
    (SELECT x.id FROM session_artifacts x WHERE x.session_id = s.id AND x.kind = 'screenshot'
     ORDER BY x.event_seq DESC LIMIT 1) AS preview_artifact_id
    FROM sessions s
    JOIN experiment_runs r ON r.id = s.run_id JOIN experiments e ON e.id = r.experiment_id
    JOIN execution_jobs j ON j.id = s.job_id
    JOIN agent_versions av ON av.id = s.agent_version_id JOIN agents a ON a.id = av.agent_id
    JOIN scenario_versions sv ON sv.id = s.scenario_version_id
    LEFT JOIN LATERAL (SELECT * FROM evaluation_results v WHERE v.session_id = s.id ORDER BY v.id DESC LIMIT 1) ev ON true";

#[derive(Deserialize, IntoParams)]
#[into_params(parameter_in = Query)]
struct SessionFilter {
    run_id: Option<Uuid>,
    agent_version_id: Option<Uuid>,
    scenario_version_id: Option<Uuid>,
    /// Verdict, for example `FAIL`.
    status: Option<String>,
    /// Finding, for example `DUPLICATE_OPERATION`.
    finding: Option<String>,
    /// Only sessions that are executing now.
    #[serde(default)]
    active: bool,
    cursor: Option<Uuid>,
    limit: Option<i64>,
}

#[utoipa::path(get, path = "/sessions", tag = "Sessions", params(SessionFilter),
    responses((status = 200, body = Page<SessionSummary>)))]
async fn list_sessions(
    State(state): State<AppState>,
    principal: Principal,
    Query(filter): Query<SessionFilter>,
) -> ApiResult<Json<Page<SessionSummary>>> {
    let paging = Paging { cursor: filter.cursor, limit: filter.limit };
    let mut tx = state.db.tenant(principal.org_id).await?;
    let sql = const_str(&[
        SESSION,
        " WHERE ($1::uuid IS NULL OR s.run_id = $1) AND ($2::uuid IS NULL OR s.agent_version_id = $2)
            AND ($3::uuid IS NULL OR s.scenario_version_id = $3) AND ($4::text IS NULL OR ev.status = $4)
            AND ($5::text IS NULL OR $5 = ANY(ev.findings))
            AND (NOT $6 OR s.state IN ('PROVISIONING','RUNNING','EVALUATING'))
            AND ($7::uuid IS NULL OR s.id < $7) ORDER BY s.id DESC LIMIT $8",
    ]);
    let mut rows: Vec<SessionSummary> = sqlx::query_as(sql)
        .bind(filter.run_id)
        .bind(filter.agent_version_id)
        .bind(filter.scenario_version_id)
        .bind(filter.status)
        .bind(filter.finding)
        .bind(filter.active)
        .bind(paging.cursor)
        .bind(paging.fetch())
        .fetch_all(&mut *tx)
        .await?;
    for row in &mut rows {
        row.preview_url = row.preview_artifact_id.map(|id| signed_path(&state, id));
    }
    Ok(Json(paging.page(rows, |r| r.id)))
}

#[derive(Serialize, ToSchema)]
struct Replay {
    session: SessionSummary,
    scenario: ScenarioDefinition,
    viewport: Option<String>,
    termination: Option<Termination>,
    error_message: Option<String>,
    /// Statement made by the agent. Not evidence.
    agent_report: Option<AgentReport>,
    /// State read from the application's backend by OVXA.
    outcome: Option<Outcome>,
    evaluation: Option<StoredEvaluation>,
    /// Earlier verdicts, newest first.
    previous_evaluations: Vec<StoredEvaluation>,
    events: Vec<SessionEvent>,
    artifacts: Vec<Artifact>,
    /// Event time at which the video starts.
    video_offset_ms: Option<i32>,
    costs: Vec<CostLine>,
}

#[derive(Serialize, FromRow, ToSchema)]
struct Outcome {
    source: String,
    #[schema(value_type = BusinessState)]
    state: Db<BusinessState>,
    content_hash: String,
    captured_at: DateTime<Utc>,
}

#[derive(Serialize, FromRow, ToSchema)]
struct StoredEvaluation {
    id: Uuid,
    evaluator_version: String,
    status: String,
    classification: String,
    findings: Vec<String>,
    score: i32,
    claim_correct: Option<bool>,
    #[schema(value_type = Vec<AssertionResult>)]
    assertions: Db<Vec<AssertionResult>>,
    created_at: DateTime<Utc>,
}

#[derive(Serialize, FromRow, ToSchema)]
struct SessionEvent {
    seq: i64,
    /// Milliseconds since the browser context was created, from a monotonic clock.
    t_ms: i64,
    /// `lifecycle`, `navigation`, `action`, `decision`, `report`, `console`, `blocked` or `error`
    kind: String,
    name: String,
    #[schema(value_type = Object)]
    detail: Value,
}

#[derive(Serialize, FromRow, ToSchema)]
struct Artifact {
    id: Uuid,
    /// `screenshot`, `video` or `trace`
    kind: String,
    name: String,
    content_type: String,
    size_bytes: i64,
    sha256: String,
    event_seq: Option<i64>,
    t_ms: Option<i64>,
    /// Temporary link.
    #[sqlx(skip)]
    url: String,
}

#[derive(Serialize, FromRow, ToSchema)]
struct CostLine {
    provider: String,
    service: String,
    unit: String,
    region: String,
    quantity: i64,
    amount_micros: i64,
    currency: String,
    status: String,
    effective_date: chrono::NaiveDate,
    source_url: String,
}

/// Fields needed to evaluate a session again.
#[derive(FromRow)]
struct Recorded {
    definition: Db<ScenarioDefinition>,
    viewport: Option<String>,
    termination: Option<String>,
    error_message: Option<String>,
    agent_report: Option<Db<AgentReport>>,
    video_offset_ms: Option<i32>,
}

async fn recorded(connection: &mut PgConnection, id: Uuid) -> ApiResult<Recorded> {
    sqlx::query_as(
        "SELECT sv.definition, s.viewport, s.termination, s.error_message, s.agent_report, s.video_offset_ms
         FROM sessions s JOIN scenario_versions sv ON sv.id = s.scenario_version_id WHERE s.id = $1",
    )
    .bind(id)
    .fetch_optional(connection)
    .await?
    .ok_or(ApiError::NotFound("Session"))
}

async fn load_replay(state: &AppState, connection: &mut PgConnection, id: Uuid) -> ApiResult<Replay> {
    let recorded = recorded(connection, id).await?;
    let mut session: SessionSummary = sqlx::query_as(const_str(&[SESSION, " WHERE s.id = $1"]))
        .bind(id)
        .fetch_one(&mut *connection)
        .await?;
    session.preview_url = session.preview_artifact_id.map(|a| signed_path(state, a));
    let outcome = sqlx::query_as(
        "SELECT source, state, content_hash, captured_at FROM business_outcomes WHERE session_id = $1",
    )
    .bind(id)
    .fetch_optional(&mut *connection)
    .await?;
    let mut evaluations: Vec<StoredEvaluation> = sqlx::query_as(
        "SELECT id, evaluator_version, status, classification, findings, score, claim_correct, assertions, created_at
         FROM evaluation_results WHERE session_id = $1 ORDER BY id DESC",
    )
    .bind(id)
    .fetch_all(&mut *connection)
    .await?;
    let events = sqlx::query_as(
        "SELECT seq, t_ms, kind, name, detail FROM session_events WHERE session_id = $1 ORDER BY seq",
    )
    .bind(id)
    .fetch_all(&mut *connection)
    .await?;
    let mut artifacts: Vec<Artifact> = sqlx::query_as(
        "SELECT id, kind, name, content_type, size_bytes, sha256, event_seq, t_ms FROM session_artifacts
         WHERE session_id = $1 ORDER BY event_seq NULLS LAST, name",
    )
    .bind(id)
    .fetch_all(&mut *connection)
    .await?;
    for artifact in &mut artifacts {
        artifact.url = signed_path(state, artifact.id);
    }
    let costs = sqlx::query_as(
        "SELECT p.provider, p.service, p.unit, p.region, c.quantity, c.amount_micros, p.currency, c.status,
                p.effective_date, p.source_url
         FROM cost_records c JOIN price_catalog p ON p.id = c.price_id WHERE c.session_id = $1 ORDER BY p.unit",
    )
    .bind(id)
    .fetch_all(&mut *connection)
    .await?;
    let previous_evaluations = if evaluations.is_empty() { vec![] } else { evaluations.split_off(1) };
    Ok(Replay {
        session,
        scenario: recorded.definition.0,
        viewport: recorded.viewport,
        termination: recorded.termination.and_then(|t| t.parse().ok()),
        error_message: recorded.error_message,
        agent_report: recorded.agent_report.map(|r| r.0),
        outcome,
        evaluation: evaluations.pop(),
        previous_evaluations,
        events,
        artifacts,
        video_offset_ms: recorded.video_offset_ms,
        costs,
    })
}

/// Everything recorded about a session: events, artifacts, backend state and verdicts.
#[utoipa::path(get, path = "/sessions/{id}", tag = "Sessions", params(("id" = Uuid, Path)),
    responses((status = 200, body = Replay), (status = 404, body = ErrorBody)))]
async fn replay(
    State(state): State<AppState>,
    principal: Principal,
    Path(id): Path<Uuid>,
) -> ApiResult<Json<Replay>> {
    let mut tx = state.db.tenant(principal.org_id).await?;
    load_replay(&state, &mut tx, id).await.map(Json)
}

/// Evaluate the stored evidence again with the current rules. Earlier verdicts are kept.
#[utoipa::path(post, path = "/sessions/{id}/reevaluate", tag = "Sessions", params(("id" = Uuid, Path)),
    responses((status = 200, body = Replay), (status = 409, body = ErrorBody)))]
async fn reevaluate(
    State(state): State<AppState>,
    principal: Principal,
    Path(id): Path<Uuid>,
) -> ApiResult<Json<Replay>> {
    principal.require(Permission::Execute)?;
    let mut tx = state.db.tenant(principal.org_id).await?;
    let recorded = recorded(&mut tx, id).await?;
    let termination: Termination =
        recorded.termination.as_deref().and_then(|t| t.parse().ok()).ok_or_else(|| {
            ApiError::conflict(
                "NOT_EVALUABLE",
                "This session has not finished, so there is nothing to evaluate.",
            )
        })?;
    let outcome: Option<(Uuid, Db<BusinessState>)> =
        sqlx::query_as("SELECT id, state FROM business_outcomes WHERE session_id = $1")
            .bind(id)
            .fetch_optional(&mut *tx)
            .await?;
    let actions: BTreeMap<String, i64> = action_index(&mut tx, id).await?;
    let evaluation = evaluate(&Input {
        scenario: &recorded.definition,
        state: outcome.as_ref().map(|o| &o.1.0),
        report: recorded.agent_report.as_ref().map(|r| &r.0),
        termination,
        action_index: &actions,
    });
    insert_evaluation(&mut tx, principal.org_id, id, outcome.map(|o| o.0), &evaluation).await?;
    let metadata = json!({ "evaluator_version": evaluation.evaluator_version, "status": evaluation.status });
    principal.audit(&mut tx, "session.reevaluated", ("session", id), metadata).await?;
    let replay = load_replay(&state, &mut tx, id).await?;
    tx.commit().await?;
    Ok(Json(replay))
}
