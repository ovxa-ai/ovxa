use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::header::{CONTENT_DISPOSITION, CONTENT_TYPE};
use axum::response::IntoResponse;
use chrono::{DateTime, Utc};
use ovxa_core::plan::ExecutionPlan;
use ovxa_core::role::Permission;
use ovxa_core::state::RunState;
use serde::{Deserialize, Serialize};
use serde_json::json;
use sqlx::types::Json as Db;
use sqlx::{FromRow, PgConnection};
use utoipa::{IntoParams, ToSchema};
use utoipa_axum::router::OpenApiRouter;
use utoipa_axum::routes;
use uuid::Uuid;

use super::{Page, Paging, const_str};
use crate::AppState;
use crate::auth::Principal;
use crate::error::{ApiError, ApiResult, ErrorBody};
use crate::metrics::{Cohort, Metrics, SESSION_FACTS, metrics};
use crate::scheduler::{RunCommand, command_run, seal_cancelled};

pub fn router() -> OpenApiRouter<AppState> {
    OpenApiRouter::new()
        .routes(routes!(list_runs))
        .routes(routes!(get_run))
        .routes(routes!(run_results))
        .routes(routes!(export_run))
        .routes(routes!(pause_run))
        .routes(routes!(resume_run))
        .routes(routes!(cancel_run))
}

#[derive(Debug, Serialize, FromRow, ToSchema)]
pub struct RunSummary {
    pub id: Uuid,
    pub experiment_id: Uuid,
    pub experiment_name: String,
    pub project_id: Uuid,
    pub number: i32,
    #[schema(value_type = RunState)]
    pub state: String,
    pub state_reason: Option<String>,
    #[schema(value_type = ExecutionPlan)]
    pub plan: Db<ExecutionPlan>,
    pub budget_micros: Option<i64>,
    pub budget_approved_by: Option<String>,
    pub created_by: String,
    pub created_at: DateTime<Utc>,
    pub started_at: Option<DateTime<Utc>>,
    pub finished_at: Option<DateTime<Utc>>,
    pub jobs_total: i64,
    pub jobs_queued: i64,
    pub jobs_active: i64,
    /// Jobs that produced a verdict, whatever the verdict is.
    pub jobs_succeeded: i64,
    pub jobs_failed: i64,
    pub jobs_cancelled: i64,
    pub sessions_passed: i64,
    pub cost_micros: i64,
}

const RUN: &str = "SELECT r.id, r.experiment_id, e.name AS experiment_name, r.project_id, r.number, r.state, r.state_reason,
    r.plan, r.budget_micros, r.budget_approved_by, r.created_by, r.created_at, r.started_at, r.finished_at,
    jobs.total AS jobs_total, jobs.queued AS jobs_queued, jobs.active AS jobs_active, jobs.succeeded AS jobs_succeeded,
    jobs.failed AS jobs_failed, jobs.cancelled AS jobs_cancelled,
    (SELECT count(*) FROM sessions s
     JOIN LATERAL (SELECT status FROM evaluation_results v WHERE v.session_id = s.id ORDER BY v.id DESC LIMIT 1) ev ON true
     WHERE s.run_id = r.id AND ev.status = 'PASS') AS sessions_passed,
    (SELECT coalesce(sum(c.amount_micros), 0)::bigint FROM cost_records c WHERE c.run_id = r.id) AS cost_micros
    FROM experiment_runs r JOIN experiments e ON e.id = r.experiment_id
    CROSS JOIN LATERAL (SELECT count(*) AS total, count(*) FILTER (WHERE state = 'QUEUED') AS queued,
        count(*) FILTER (WHERE state IN ('LEASED','RUNNING','EVALUATING')) AS active,
        count(*) FILTER (WHERE state = 'SUCCEEDED') AS succeeded, count(*) FILTER (WHERE state = 'FAILED') AS failed,
        count(*) FILTER (WHERE state = 'CANCELLED') AS cancelled FROM execution_jobs j WHERE j.run_id = r.id) jobs";

pub async fn load_run(connection: &mut PgConnection, id: Uuid) -> ApiResult<RunSummary> {
    sqlx::query_as(const_str(&[RUN, " WHERE r.id = $1"]))
        .bind(id)
        .fetch_optional(connection)
        .await?
        .ok_or(ApiError::NotFound("Run"))
}

#[derive(Deserialize, IntoParams)]
#[into_params(parameter_in = Query)]
struct RunFilter {
    experiment_id: Option<Uuid>,
    project_id: Option<Uuid>,
    cursor: Option<Uuid>,
    limit: Option<i64>,
}

#[utoipa::path(get, path = "/runs", tag = "Runs", params(RunFilter), responses((status = 200, body = Page<RunSummary>)))]
async fn list_runs(
    State(state): State<AppState>,
    principal: Principal,
    Query(filter): Query<RunFilter>,
) -> ApiResult<Json<Page<RunSummary>>> {
    let paging = Paging { cursor: filter.cursor, limit: filter.limit };
    let mut tx = state.db.tenant(principal.org_id).await?;
    let sql = const_str(&[
        RUN,
        " WHERE ($1::uuid IS NULL OR r.experiment_id = $1) AND ($2::uuid IS NULL OR r.project_id = $2)
            AND ($3::uuid IS NULL OR r.id < $3) ORDER BY r.id DESC LIMIT $4",
    ]);
    let rows: Vec<RunSummary> = sqlx::query_as(sql)
        .bind(filter.experiment_id)
        .bind(filter.project_id)
        .bind(paging.cursor)
        .bind(paging.fetch())
        .fetch_all(&mut *tx)
        .await?;
    Ok(Json(paging.page(rows, |r| r.id)))
}

#[utoipa::path(get, path = "/runs/{id}", tag = "Runs", params(("id" = Uuid, Path)),
    responses((status = 200, body = RunSummary), (status = 404, body = ErrorBody)))]
async fn get_run(
    State(state): State<AppState>,
    principal: Principal,
    Path(id): Path<Uuid>,
) -> ApiResult<Json<RunSummary>> {
    let mut tx = state.db.tenant(principal.org_id).await?;
    load_run(&mut tx, id).await.map(Json)
}

#[derive(Serialize, ToSchema)]
struct RunResults {
    overall: Metrics,
    agents: Vec<AgentResults>,
    /// One entry per combination of agent version, scenario and verdict.
    matrix: Vec<MatrixCell>,
    assertions: Vec<AssertionBreakdown>,
}

#[derive(Serialize, ToSchema)]
struct AgentResults {
    agent_version_id: Uuid,
    agent_name: String,
    version: String,
    metrics: Metrics,
}

#[derive(Serialize, FromRow, ToSchema)]
struct MatrixCell {
    agent_version_id: Uuid,
    scenario_version_id: Uuid,
    scenario_name: String,
    status: String,
    classification: String,
    sessions: i64,
    /// One of the sessions, to open as an example.
    example_session_id: Uuid,
}

#[derive(Serialize, FromRow, ToSchema)]
struct AssertionBreakdown {
    assertion: String,
    passed: i64,
    failed: i64,
}

#[utoipa::path(get, path = "/runs/{id}/results", tag = "Runs", params(("id" = Uuid, Path)),
    responses((status = 200, body = RunResults), (status = 404, body = ErrorBody)))]
async fn run_results(
    State(state): State<AppState>,
    principal: Principal,
    Path(id): Path<Uuid>,
) -> ApiResult<Json<RunResults>> {
    let mut tx = state.db.tenant(principal.org_id).await?;
    load_run(&mut tx, id).await?;
    let cohort = Cohort { run_id: Some(id), ..Default::default() };
    let overall = metrics(&mut tx, &cohort).await?;
    let versions: Vec<(Uuid, String, String)> = sqlx::query_as(
        "SELECT v.id, a.name, v.version FROM agent_versions v JOIN agents a ON a.id = v.agent_id
         WHERE v.id IN (SELECT agent_version_id FROM execution_jobs WHERE run_id = $1) ORDER BY a.id, v.id",
    )
    .bind(id)
    .fetch_all(&mut *tx)
    .await?;
    let mut agents = Vec::with_capacity(versions.len());
    for (agent_version_id, agent_name, version) in versions {
        let cohort = Cohort { agent_version_id: Some(agent_version_id), ..cohort.clone() };
        agents.push(AgentResults {
            agent_version_id,
            agent_name,
            version,
            metrics: metrics(&mut tx, &cohort).await?,
        });
    }
    let matrix = sqlx::query_as(const_str(&[
        "SELECT s.agent_version_id, s.scenario_version_id, sv.name AS scenario_name, ev.status, ev.classification,
                count(*) AS sessions, (array_agg(s.id ORDER BY s.id))[1] AS example_session_id
         FROM sessions s JOIN scenario_versions sv ON sv.id = s.scenario_version_id",
        SESSION_FACTS,
        " WHERE s.run_id = $1 GROUP BY 1, 2, 3, 4, 5 ORDER BY 2, 1, 4",
    ]))
    .bind(id)
    .fetch_all(&mut *tx)
    .await?;
    let assertions = sqlx::query_as(const_str(&[
        "SELECT a ->> 'assertion' AS assertion, count(*) FILTER (WHERE (a ->> 'passed')::boolean) AS passed,
                count(*) FILTER (WHERE NOT (a ->> 'passed')::boolean) AS failed
         FROM sessions s",
        SESSION_FACTS,
        " CROSS JOIN LATERAL jsonb_array_elements(ev.assertions) a WHERE s.run_id = $1 GROUP BY 1 ORDER BY 3 DESC, 1",
    ]))
    .bind(id)
    .fetch_all(&mut *tx)
    .await?;
    Ok(Json(RunResults { overall, agents, matrix, assertions }))
}

/// Quotes a CSV field. A leading formula character is neutralized, because
/// spreadsheets would otherwise execute it.
fn csv_field(value: &str) -> String {
    let guard = if value.starts_with(['=', '+', '-', '@', '\t', '\r']) { "'" } else { "" };
    format!("\"{guard}{}\"", value.replace('"', "\"\""))
}

/// All attempts of the run as CSV.
#[utoipa::path(get, path = "/runs/{id}/export", tag = "Runs", params(("id" = Uuid, Path)),
    responses((status = 200, content_type = "text/csv", body = String), (status = 404, body = ErrorBody)))]
async fn export_run(
    State(state): State<AppState>,
    principal: Principal,
    Path(id): Path<Uuid>,
) -> ApiResult<impl IntoResponse> {
    #[derive(FromRow)]
    struct Row {
        id: Uuid,
        agent: String,
        version: String,
        scenario: String,
        browser: String,
        repetition: i32,
        attempt: i32,
        status: String,
        classification: String,
        score: i32,
        claim_correct: Option<bool>,
        reported: Option<String>,
        duration_ms: Option<i64>,
        micros: Option<i64>,
    }
    let mut tx = state.db.tenant(principal.org_id).await?;
    let run = load_run(&mut tx, id).await?;
    let rows: Vec<Row> = sqlx::query_as(const_str(&[
        "SELECT s.id, a.name AS agent, av.version, sv.name AS scenario, s.browser, j.repetition, s.attempt, ev.status,
                ev.classification, ev.score, ev.claim_correct, s.agent_report ->> 'outcome' AS reported, s.duration_ms, cost.micros
         FROM sessions s JOIN execution_jobs j ON j.id = s.job_id
         JOIN agent_versions av ON av.id = s.agent_version_id JOIN agents a ON a.id = av.agent_id
         JOIN scenario_versions sv ON sv.id = s.scenario_version_id",
        SESSION_FACTS,
        " WHERE s.run_id = $1 ORDER BY s.id",
    ]))
    .bind(id)
    .fetch_all(&mut *tx)
    .await?;
    let mut csv = String::from(
        "session_id,agent,agent_version,scenario,browser,repetition,attempt,status,classification,score,\
         agent_reported,report_correct,duration_ms,estimated_cost_micro_usd\n",
    );
    let optional = |v: Option<i64>| v.map(|v| v.to_string()).unwrap_or_default();
    for r in rows {
        let fields = [
            r.id.to_string(),
            csv_field(&r.agent),
            r.version,
            csv_field(&r.scenario),
            r.browser,
            r.repetition.to_string(),
            r.attempt.to_string(),
            r.status,
            r.classification,
            r.score.to_string(),
            r.reported.unwrap_or_default(),
            r.claim_correct.map(|c| c.to_string()).unwrap_or_default(),
            optional(r.duration_ms),
            optional(r.micros),
        ];
        csv.push_str(&fields.join(","));
        csv.push('\n');
    }
    let disposition = format!("attachment; filename=\"ovxa-run-{}-{id}.csv\"", run.number);
    Ok(([(CONTENT_TYPE, "text/csv; charset=utf-8".to_owned()), (CONTENT_DISPOSITION, disposition)], csv))
}

async fn command(
    state: &AppState,
    principal: &Principal,
    id: Uuid,
    command: RunCommand,
) -> ApiResult<Json<RunSummary>> {
    principal.require(Permission::Execute)?;
    let mut tx = state.db.system().begin().await?;
    // The system role sees every tenant, so the organization is passed on and
    // checked together with the run id.
    command_run(&mut tx, principal.org_id, id, command).await?;
    let action = match command {
        RunCommand::Pause => "run.paused",
        RunCommand::Resume => "run.resumed",
        RunCommand::Cancel => "run.cancelled",
    };
    principal.audit(&mut tx, action, ("run", id), json!({})).await?;
    tx.commit().await?;
    if matches!(command, RunCommand::Cancel) {
        seal_cancelled(state, id).await?;
    }
    let mut tx = state.db.tenant(principal.org_id).await?;
    load_run(&mut tx, id).await.map(Json)
}

/// Stop starting sessions. Active sessions finish.
#[utoipa::path(post, path = "/runs/{id}/pause", tag = "Runs", params(("id" = Uuid, Path)),
    responses((status = 200, body = RunSummary), (status = 409, body = ErrorBody)))]
async fn pause_run(
    State(state): State<AppState>,
    principal: Principal,
    Path(id): Path<Uuid>,
) -> ApiResult<Json<RunSummary>> {
    command(&state, &principal, id, RunCommand::Pause).await
}

#[utoipa::path(post, path = "/runs/{id}/resume", tag = "Runs", params(("id" = Uuid, Path)),
    responses((status = 200, body = RunSummary), (status = 409, body = ErrorBody)))]
async fn resume_run(
    State(state): State<AppState>,
    principal: Principal,
    Path(id): Path<Uuid>,
) -> ApiResult<Json<RunSummary>> {
    command(&state, &principal, id, RunCommand::Resume).await
}

/// Cancel the run, including active sessions.
#[utoipa::path(post, path = "/runs/{id}/cancel", tag = "Runs", params(("id" = Uuid, Path)),
    responses((status = 200, body = RunSummary), (status = 409, body = ErrorBody)))]
async fn cancel_run(
    State(state): State<AppState>,
    principal: Principal,
    Path(id): Path<Uuid>,
) -> ApiResult<Json<RunSummary>> {
    command(&state, &principal, id, RunCommand::Cancel).await
}

#[cfg(test)]
mod tests {
    use super::csv_field;

    #[test]
    fn csv_fields_are_quoted_and_inert() {
        assert_eq!(csv_field("a \"b\", c"), "\"a \"\"b\"\", c\"");
        assert_eq!(csv_field("=HYPERLINK(1)"), "\"'=HYPERLINK(1)\"");
    }
}
