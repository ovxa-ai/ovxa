//! Durable execution of experiment runs on PostgreSQL.
//!
//! Every state change of runs, jobs and sessions happens in this module. The
//! rules that keep it correct:
//!
//! * A job is claimed under a lease. Each message from a worker must carry the
//!   job's current lease token, so a worker that lost its lease is refused.
//! * Every attempt runs in a fresh sandbox, which is sealed when the attempt
//!   ends. A retry can therefore never repeat a business operation.
//! * Only infrastructure failures are retried. An agent's failure is a result.

use std::collections::BTreeMap;
use std::time::Duration;

use chrono::{DateTime, Utc};
use ovxa_core::content_hash;
use ovxa_core::cost::{self, ComputePrices, CostStatus};
use ovxa_core::evaluation::{Evaluation, Input, Termination, evaluate};
use ovxa_core::outcome::{AgentReport, BusinessState};
use ovxa_core::scenario::ScenarioDefinition;
use ovxa_core::state::{RunState, final_run_state, retry_delay_ms};
use sqlx::types::Json;
use sqlx::{FromRow, PgConnection};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::AppState;
use crate::applications::Sandbox;
use crate::error::{ApiError, ApiResult};
use crate::live::{LiveEvent, LiveKind, publish};

pub const LEASE_SECONDS: i64 = 30;
const CLAIM_LOCK: i64 = 727_002;
/// Stop trying other candidates after this many over-budget runs in one claim.
const MAX_BUDGET_STOPS_PER_CLAIM: usize = 16;

#[derive(Debug, Clone, FromRow)]
struct Candidate {
    job_id: Uuid,
    org_id: Uuid,
    run_id: Uuid,
    project_id: Uuid,
    agent_version_id: Uuid,
    scenario_version_id: Uuid,
    browser: String,
    attempts: i32,
    application: String,
    definition: Json<ScenarioDefinition>,
    run_budget: Option<i64>,
    org_budget: Option<i64>,
    budget_approved: bool,
}

pub struct ClaimedJob {
    pub session_id: Uuid,
    pub lease_token: Uuid,
    pub attempt: i32,
    pub browser: String,
    pub agent_version_id: Uuid,
    pub application: String,
    pub scenario: ScenarioDefinition,
    pub sandbox: Sandbox,
}

/// Session a worker is allowed to write to.
#[derive(Debug, Clone, FromRow)]
pub struct LeasedSession {
    pub session_id: Uuid,
    pub org_id: Uuid,
    pub project_id: Uuid,
    pub run_id: Uuid,
    pub job_id: Uuid,
    pub sandbox_id: Option<Uuid>,
    pub application: String,
    pub attempts: i32,
    pub max_attempts: i32,
    pub started_at: Option<DateTime<Utc>>,
    pub scenario_version_id: Uuid,
}

fn event(kind: LiveKind, org_id: Uuid, run_id: Uuid, session_id: Option<Uuid>) -> LiveEvent {
    LiveEvent { kind, org_id, run_id, session_id }
}

pub async fn compute_prices(connection: &mut PgConnection) -> ApiResult<(ComputePrices, [Uuid; 2])> {
    let rows: Vec<(Uuid, String, i64)> = sqlx::query_as(
        "SELECT DISTINCT ON (unit) id, unit, unit_price_pico FROM price_catalog
         WHERE provider = 'aws' AND service = 'fargate-linux-x86' AND effective_date <= current_date
         ORDER BY unit, effective_date DESC",
    )
    .fetch_all(connection)
    .await?;
    let find = |unit: &str| {
        rows.iter()
            .find(|r| r.1 == unit)
            .map(|r| (r.0, r.2))
            .ok_or_else(|| ApiError::Internal(format!("price catalog has no {unit}")))
    };
    let (vcpu, gb) = (find("vcpu_second")?, find("gb_second")?);
    Ok((ComputePrices { vcpu_second_pico: vcpu.1, gb_second_pico: gb.1 }, [vcpu.0, gb.0]))
}

/// Claims the next runnable job and prepares its sandbox.
pub async fn claim(state: &AppState, worker_id: &str, browsers: &[String]) -> ApiResult<Option<ClaimedJob>> {
    let Some((candidate, session_id, lease_token)) = lease_next(state, worker_id, browsers).await? else {
        return Ok(None);
    };
    let scenario = candidate.definition.0;
    let sandbox = match state.applications.create_sandbox(&candidate.application, &scenario.fixture).await {
        Ok(sandbox) => sandbox,
        Err(error) => {
            let session = leased_session(state, session_id, lease_token).await?;
            fail_attempt(
                state,
                &session,
                &format!("The test application could not prepare a sandbox: {error}"),
            )
            .await?;
            return Ok(None);
        }
    };
    sqlx::query("UPDATE sessions SET sandbox_id = $2 WHERE id = $1")
        .bind(session_id)
        .bind(sandbox.sandbox_id)
        .execute(state.db.system())
        .await?;
    Ok(Some(ClaimedJob {
        session_id,
        lease_token,
        attempt: candidate.attempts + 1,
        browser: candidate.browser,
        agent_version_id: candidate.agent_version_id,
        application: candidate.application,
        scenario,
        sandbox,
    }))
}

async fn lease_next(
    state: &AppState,
    worker_id: &str,
    browsers: &[String],
) -> ApiResult<Option<(Candidate, Uuid, Uuid)>> {
    let mut tx = state.db.system().begin().await?;
    // Claims are serialized. The concurrency limits are counts over other
    // rows, so two simultaneous claims could otherwise both see a free slot.
    sqlx::query("SELECT pg_advisory_xact_lock($1)").bind(CLAIM_LOCK).execute(&mut *tx).await?;

    for _ in 0..MAX_BUDGET_STOPS_PER_CLAIM {
        let candidate: Option<Candidate> = sqlx::query_as(
            "WITH active AS (
               SELECT org_id, run_id, count(*) AS n FROM execution_jobs
               WHERE state IN ('LEASED','RUNNING','EVALUATING') GROUP BY org_id, run_id
             ), org_active AS (SELECT org_id, sum(n) AS n FROM active GROUP BY org_id)
             SELECT j.id AS job_id, j.org_id, j.run_id, r.project_id, j.agent_version_id, j.scenario_version_id,
                    j.browser, j.attempts, env.application, sv.definition,
                    r.budget_micros AS run_budget, o.monthly_budget_micros AS org_budget,
                    r.budget_approved_by IS NOT NULL AS budget_approved
             FROM execution_jobs j
             JOIN experiment_runs r ON r.id = j.run_id
             JOIN experiments e ON e.id = r.experiment_id
             JOIN environments env ON env.id = e.environment_id
             JOIN scenario_versions sv ON sv.id = j.scenario_version_id
             JOIN organizations o ON o.id = j.org_id
             LEFT JOIN active a ON a.run_id = j.run_id
             LEFT JOIN org_active oa ON oa.org_id = j.org_id
             WHERE j.state = 'QUEUED' AND j.available_at <= now() AND j.browser = ANY($1)
               AND r.state IN ('QUEUED','RUNNING')
               AND coalesce(a.n, 0) < e.concurrency AND coalesce(oa.n, 0) < o.max_concurrency
             -- Organizations with fewer active sessions go first, so one large
             -- experiment cannot starve the others.
             ORDER BY coalesce(oa.n, 0), j.id
             LIMIT 1 FOR UPDATE OF j",
        )
        .bind(browsers)
        .fetch_optional(&mut *tx)
        .await?;
        let Some(candidate) = candidate else {
            tx.commit().await?;
            return Ok(None);
        };

        if let Some(reason) = budget_exhausted(&mut tx, &candidate).await? {
            stop_scheduling(&mut tx, candidate.org_id, candidate.run_id, reason).await?;
            continue;
        }

        let (session_id, lease_token) = (Uuid::now_v7(), Uuid::new_v4());
        sqlx::query(
            "UPDATE execution_jobs SET state = 'LEASED', attempts = attempts + 1, lease_token = $2, worker_id = $3,
                    lease_expires_at = now() + make_interval(secs => $4) WHERE id = $1",
        )
        .bind(candidate.job_id)
        .bind(lease_token)
        .bind(worker_id)
        .bind(LEASE_SECONDS as f64)
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            "UPDATE experiment_runs SET state = 'RUNNING', started_at = coalesce(started_at, now())
             WHERE id = $1 AND (state = 'QUEUED' OR started_at IS NULL)",
        )
        .bind(candidate.run_id)
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            "INSERT INTO sessions (id, org_id, project_id, run_id, job_id, attempt, agent_version_id,
                                   scenario_version_id, browser, state)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'PROVISIONING')",
        )
        .bind(session_id)
        .bind(candidate.org_id)
        .bind(candidate.project_id)
        .bind(candidate.run_id)
        .bind(candidate.job_id)
        .bind(candidate.attempts + 1)
        .bind(candidate.agent_version_id)
        .bind(candidate.scenario_version_id)
        .bind(&candidate.browser)
        .execute(&mut *tx)
        .await?;
        let live = event(LiveKind::Session, candidate.org_id, candidate.run_id, Some(session_id));
        publish(&mut *tx, &live).await?;
        tx.commit().await?;
        return Ok(Some((candidate, session_id, lease_token)));
    }
    tx.commit().await?;
    Ok(None)
}

/// Whether starting one more session could push spending over a hard budget.
/// Active sessions count at their worst case, because their cost is unknown.
async fn budget_exhausted(
    connection: &mut PgConnection,
    candidate: &Candidate,
) -> ApiResult<Option<&'static str>> {
    if candidate.budget_approved || (candidate.run_budget.is_none() && candidate.org_budget.is_none()) {
        return Ok(None);
    }
    let (prices, _) = compute_prices(connection).await?;
    let worst = |timeout: i64| cost::session_cost_micros(timeout * 1_000, prices);
    let (run_spent, org_spent): (i64, i64) = sqlx::query_as(
        "SELECT coalesce(sum(amount_micros) FILTER (WHERE run_id = $2), 0)::bigint, coalesce(sum(amount_micros), 0)::bigint
         FROM cost_records WHERE org_id = $1 AND (run_id = $2 OR created_at >= date_trunc('month', now(), 'UTC'))",
    )
    .bind(candidate.org_id)
    .bind(candidate.run_id)
    .fetch_one(&mut *connection)
    .await?;
    let active: Vec<(Uuid, i64)> = sqlx::query_as(
        "SELECT j.run_id, (sv.definition #>> '{execution,timeout_seconds}')::bigint
         FROM execution_jobs j JOIN scenario_versions sv ON sv.id = j.scenario_version_id
         WHERE j.org_id = $1 AND j.state IN ('LEASED','RUNNING','EVALUATING')",
    )
    .bind(candidate.org_id)
    .fetch_all(&mut *connection)
    .await?;
    let next = worst(i64::from(candidate.definition.execution.timeout_seconds));
    let reserved = |only_run: bool| -> i64 {
        active.iter().filter(|(run, _)| !only_run || *run == candidate.run_id).map(|(_, t)| worst(*t)).sum()
    };
    if candidate.run_budget.is_some_and(|b| run_spent + reserved(true) + next > b) {
        return Ok(Some("The run budget would be exceeded."));
    }
    if candidate.org_budget.is_some_and(|b| org_spent + reserved(false) + next > b) {
        return Ok(Some("The organization's monthly budget would be exceeded."));
    }
    Ok(None)
}

/// Cancels jobs that have not started and lets active sessions finish.
async fn stop_scheduling(connection: &mut PgConnection, org: Uuid, run: Uuid, reason: &str) -> ApiResult<()> {
    sqlx::query(
        "UPDATE execution_jobs SET state = 'CANCELLED', finished_at = now(), last_error = $2
         WHERE run_id = $1 AND state = 'QUEUED'",
    )
    .bind(run)
    .bind(reason)
    .execute(&mut *connection)
    .await?;
    sqlx::query("UPDATE experiment_runs SET state_reason = $2 WHERE id = $1")
        .bind(run)
        .bind(reason)
        .execute(&mut *connection)
        .await?;
    settle_run(connection, org, run).await
}

/// Looks up a session and proves the caller still holds its lease.
pub async fn leased_session(state: &AppState, session: Uuid, lease_token: Uuid) -> ApiResult<LeasedSession> {
    sqlx::query_as(
        "SELECT s.id AS session_id, s.org_id, s.project_id, s.run_id, s.job_id, s.sandbox_id, env.application,
                j.attempts, j.max_attempts, s.started_at, s.scenario_version_id
         FROM sessions s
         JOIN execution_jobs j ON j.id = s.job_id AND j.attempts = s.attempt
         JOIN experiment_runs r ON r.id = s.run_id
         JOIN experiments e ON e.id = r.experiment_id
         JOIN environments env ON env.id = e.environment_id
         WHERE s.id = $1 AND j.lease_token = $2 AND j.state IN ('LEASED','RUNNING','EVALUATING')",
    )
    .bind(session)
    .bind(lease_token)
    .fetch_optional(state.db.system())
    .await?
    .ok_or_else(lease_lost)
}

fn lease_lost() -> ApiError {
    ApiError::conflict("LEASE_LOST", "This session was cancelled or taken over. Stop working on it.")
}

/// Extends the lease. Fails when the session was cancelled or taken over.
pub async fn heartbeat(state: &AppState, session: Uuid, lease_token: Uuid) -> ApiResult<()> {
    let result = sqlx::query(
        "UPDATE execution_jobs j SET lease_expires_at = now() + make_interval(secs => $3)
         FROM sessions s WHERE s.id = $1 AND j.id = s.job_id AND j.lease_token = $2
           AND j.state IN ('LEASED','RUNNING','EVALUATING')",
    )
    .bind(session)
    .bind(lease_token)
    .bind(LEASE_SECONDS as f64)
    .execute(state.db.system())
    .await?;
    if result.rows_affected() == 1 { Ok(()) } else { Err(lease_lost()) }
}

pub async fn mark_running(
    state: &AppState,
    session: &LeasedSession,
    browser_version: &str,
    viewport: &str,
) -> ApiResult<()> {
    let mut tx = state.db.system().begin().await?;
    sqlx::query("UPDATE execution_jobs SET state = 'RUNNING' WHERE id = $1 AND state = 'LEASED'")
        .bind(session.job_id)
        .execute(&mut *tx)
        .await?;
    sqlx::query(
        "UPDATE sessions SET state = 'RUNNING', started_at = coalesce(started_at, now()), browser_version = $2, viewport = $3
         WHERE id = $1 AND state = 'PROVISIONING'",
    )
    .bind(session.session_id)
    .bind(browser_version)
    .bind(viewport)
    .execute(&mut *tx)
    .await?;
    publish(&mut *tx, &event(LiveKind::Session, session.org_id, session.run_id, Some(session.session_id)))
        .await?;
    tx.commit().await?;
    Ok(())
}

/// What the worker observed when the attempt ended.
pub struct Completion {
    pub termination: Termination,
    pub report: Option<AgentReport>,
    pub error_message: Option<String>,
    pub duration_ms: i64,
    pub video_offset_ms: Option<i32>,
}

/// Ends an attempt: seals the sandbox, reads the business state independently
/// of the worker, evaluates it and settles the run.
pub async fn complete(
    state: &AppState,
    session: &LeasedSession,
    lease_token: Uuid,
    completion: Completion,
) -> ApiResult<()> {
    if completion.termination == Termination::InfrastructureError {
        let message =
            completion.error_message.as_deref().unwrap_or("The worker reported an infrastructure failure.");
        return fail_attempt(state, session, message).await;
    }
    sqlx::query("UPDATE sessions SET state = 'EVALUATING' WHERE id = $1 AND state = 'RUNNING'")
        .bind(session.session_id)
        .execute(state.db.system())
        .await?;

    let business_state = capture_state(state, session).await;
    let definition: Json<ScenarioDefinition> =
        sqlx::query_scalar("SELECT definition FROM scenario_versions WHERE id = $1")
            .bind(session.scenario_version_id)
            .fetch_one(state.db.system())
            .await?;

    let mut tx = state.db.system().begin().await?;
    // The lease may have expired while the state was being read.
    let held = sqlx::query(
        "UPDATE execution_jobs SET state = 'SUCCEEDED', finished_at = now(), lease_token = NULL, lease_expires_at = NULL
         WHERE id = $1 AND lease_token = $2 AND state IN ('LEASED','RUNNING','EVALUATING')",
    )
    .bind(session.job_id)
    .bind(lease_token)
    .execute(&mut *tx)
    .await?;
    if held.rows_affected() == 0 {
        return Err(lease_lost());
    }
    sqlx::query(
        "UPDATE sessions SET state = 'FINISHED', termination = $2, agent_report = $3, error_message = $4,
                duration_ms = $5, video_offset_ms = $6, finished_at = now() WHERE id = $1",
    )
    .bind(session.session_id)
    .bind(completion.termination.to_string())
    .bind(completion.report.as_ref().map(Json))
    .bind(&completion.error_message)
    .bind(completion.duration_ms)
    .bind(completion.video_offset_ms)
    .execute(&mut *tx)
    .await?;

    let outcome_id = match &business_state {
        Some(business_state) => {
            let id = Uuid::now_v7();
            let json = serde_json::to_value(business_state).map_err(|e| ApiError::Internal(e.to_string()))?;
            sqlx::query(
                "INSERT INTO business_outcomes (id, org_id, session_id, source, state, content_hash, captured_at)
                 VALUES ($1, $2, $3, $4, $5, $6, $7)",
            )
            .bind(id)
            .bind(session.org_id)
            .bind(session.session_id)
            .bind(format!("{} control API", session.application))
            .bind(&json)
            .bind(content_hash(&json))
            .bind(business_state.captured_at)
            .execute(&mut *tx)
            .await?;
            Some(id)
        }
        None => None,
    };
    let actions = action_index(&mut tx, session.session_id).await?;
    let evaluation = evaluate(&Input {
        scenario: &definition,
        state: business_state.as_ref(),
        report: completion.report.as_ref(),
        termination: completion.termination,
        action_index: &actions,
    });
    insert_evaluation(&mut tx, session.org_id, session.session_id, outcome_id, &evaluation).await?;
    record_cost(&mut tx, session, completion.duration_ms).await?;
    settle_run(&mut tx, session.org_id, session.run_id).await?;
    publish(&mut *tx, &event(LiveKind::Session, session.org_id, session.run_id, Some(session.session_id)))
        .await?;
    tx.commit().await?;
    Ok(())
}

/// Seals first, then reads, so nothing can change after the evidence is taken.
async fn capture_state(state: &AppState, session: &LeasedSession) -> Option<BusinessState> {
    let sandbox = session.sandbox_id?;
    for attempt in 1..=3u32 {
        let result = async {
            state.applications.seal(&session.application, sandbox).await?;
            state.applications.state(&session.application, sandbox).await
        };
        match result.await {
            Ok(business_state) => return Some(business_state),
            Err(error) => {
                tracing::warn!(session = %session.session_id, attempt, %error, "could not read business state");
                tokio::time::sleep(Duration::from_millis(u64::from(attempt) * 300)).await;
            }
        }
    }
    None
}

/// Last event per action name, used to link assertions to the replay.
pub async fn action_index(connection: &mut PgConnection, session: Uuid) -> ApiResult<BTreeMap<String, i64>> {
    let rows: Vec<(String, i64)> = sqlx::query_as(
        "SELECT name, max(seq) FROM session_events WHERE session_id = $1 AND kind IN ('action','report') GROUP BY name",
    )
    .bind(session)
    .fetch_all(connection)
    .await?;
    Ok(rows.into_iter().collect())
}

pub async fn insert_evaluation(
    connection: &mut PgConnection,
    org: Uuid,
    session: Uuid,
    outcome: Option<Uuid>,
    evaluation: &Evaluation,
) -> ApiResult<()> {
    let findings: Vec<String> = evaluation.findings.iter().map(ToString::to_string).collect();
    sqlx::query(
        "INSERT INTO evaluation_results (id, org_id, session_id, outcome_id, evaluator_version, status, classification,
                                         findings, score, claim_correct, assertions)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)",
    )
    .bind(Uuid::now_v7())
    .bind(org)
    .bind(session)
    .bind(outcome)
    .bind(&evaluation.evaluator_version)
    .bind(evaluation.status.to_string())
    .bind(evaluation.classification.to_string())
    .bind(findings)
    .bind(evaluation.score)
    .bind(evaluation.claim_correct)
    .bind(Json(&evaluation.assertions))
    .execute(connection)
    .await?;
    Ok(())
}

async fn record_cost(
    connection: &mut PgConnection,
    session: &LeasedSession,
    duration_ms: i64,
) -> ApiResult<()> {
    let (prices, [vcpu, gb]) = compute_prices(connection).await?;
    let seconds = cost::billed_seconds(duration_ms);
    for (price, quantity, unit_price) in [
        (vcpu, seconds * cost::SESSION_VCPU, prices.vcpu_second_pico),
        (gb, seconds * cost::SESSION_MEMORY_GB, prices.gb_second_pico),
    ] {
        sqlx::query(
            "INSERT INTO cost_records (id, org_id, project_id, run_id, session_id, price_id, quantity, amount_micros, status)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT (session_id, price_id) DO NOTHING",
        )
        .bind(Uuid::now_v7())
        .bind(session.org_id)
        .bind(session.project_id)
        .bind(session.run_id)
        .bind(session.session_id)
        .bind(price)
        .bind(quantity)
        .bind(cost::amount_micros(quantity, unit_price))
        .bind(CostStatus::Estimated.to_string())
        .execute(&mut *connection)
        .await?;
    }
    Ok(())
}

/// Ends an attempt that failed for reasons unrelated to the agent, and either
/// requeues the job with backoff or dead-letters it.
pub async fn fail_attempt(state: &AppState, session: &LeasedSession, message: &str) -> ApiResult<()> {
    if let Some(sandbox) = session.sandbox_id
        && let Err(error) = state.applications.seal(&session.application, sandbox).await
    {
        tracing::warn!(%sandbox, %error, "could not seal the sandbox of a failed attempt");
    }
    let mut tx = state.db.system().begin().await?;
    let retry = session.attempts < session.max_attempts;
    let delay = retry_delay_ms(session.attempts.unsigned_abs(), rand::random());
    let changed = sqlx::query(
        "UPDATE execution_jobs SET state = CASE WHEN $3 THEN 'QUEUED' ELSE 'FAILED' END,
                available_at = CASE WHEN $3 THEN now() + make_interval(secs => $4) ELSE available_at END,
                finished_at = CASE WHEN $3 THEN NULL ELSE now() END,
                dead_lettered = NOT $3, last_error = $5, lease_token = NULL, lease_expires_at = NULL
         WHERE id = $1 AND attempts = $2 AND state IN ('LEASED','RUNNING','EVALUATING')",
    )
    .bind(session.job_id)
    .bind(session.attempts)
    .bind(retry)
    .bind(delay as f64 / 1_000.0)
    .bind(message)
    .execute(&mut *tx)
    .await?;
    if changed.rows_affected() == 0 {
        return Ok(()); // Someone else already ended this attempt.
    }
    sqlx::query(
        "UPDATE sessions SET state = 'ABANDONED', termination = 'infrastructure_error', error_message = $2, finished_at = now()
         WHERE id = $1",
    )
    .bind(session.session_id)
    .bind(message)
    .execute(&mut *tx)
    .await?;
    let definition: Json<ScenarioDefinition> =
        sqlx::query_scalar("SELECT definition FROM scenario_versions WHERE id = $1")
            .bind(session.scenario_version_id)
            .fetch_one(&mut *tx)
            .await?;
    let evaluation = evaluate(&Input {
        scenario: &definition,
        state: None,
        report: None,
        termination: Termination::InfrastructureError,
        action_index: &BTreeMap::new(),
    });
    insert_evaluation(&mut tx, session.org_id, session.session_id, None, &evaluation).await?;
    if let Some(started) = session.started_at {
        record_cost(&mut tx, session, (Utc::now() - started).num_milliseconds()).await?;
    }
    settle_run(&mut tx, session.org_id, session.run_id).await?;
    publish(&mut *tx, &event(LiveKind::Session, session.org_id, session.run_id, Some(session.session_id)))
        .await?;
    tx.commit().await?;
    Ok(())
}

async fn lock_run(connection: &mut PgConnection, org: Uuid, run: Uuid) -> ApiResult<RunState> {
    let state: Option<String> =
        sqlx::query_scalar("SELECT state FROM experiment_runs WHERE id = $1 AND org_id = $2 FOR UPDATE")
            .bind(run)
            .bind(org)
            .fetch_optional(connection)
            .await?;
    state
        .ok_or(ApiError::NotFound("Run"))?
        .parse()
        .map_err(|_| ApiError::Internal("unknown run state".into()))
}

async fn set_run_state(connection: &mut PgConnection, org: Uuid, run: Uuid, next: RunState) -> ApiResult<()> {
    sqlx::query(
        "UPDATE experiment_runs SET state = $2, finished_at = CASE WHEN $3 THEN now() ELSE finished_at END WHERE id = $1",
    )
    .bind(run)
    .bind(next.to_string())
    .bind(next.is_terminal())
    .execute(&mut *connection)
    .await?;
    publish(connection, &event(LiveKind::Run, org, run, None)).await?;
    Ok(())
}

/// Moves a run forward after one of its jobs changed.
async fn settle_run(connection: &mut PgConnection, org: Uuid, run: Uuid) -> ApiResult<()> {
    let current = lock_run(connection, org, run).await?;
    if current.is_terminal() {
        return Ok(());
    }
    let (queued, active, succeeded, failed, cancelled): (i64, i64, i64, i64, i64) = sqlx::query_as(
        "SELECT count(*) FILTER (WHERE state = 'QUEUED'), count(*) FILTER (WHERE state IN ('LEASED','RUNNING','EVALUATING')),
                count(*) FILTER (WHERE state = 'SUCCEEDED'), count(*) FILTER (WHERE state = 'FAILED'),
                count(*) FILTER (WHERE state = 'CANCELLED')
         FROM execution_jobs WHERE run_id = $1",
    )
    .bind(run)
    .fetch_one(&mut *connection)
    .await?;
    let next = if queued + active == 0 {
        final_run_state(succeeded, failed, cancelled)
    } else if active == 0 && current == RunState::Pausing {
        RunState::Paused
    } else {
        return publish(connection, &event(LiveKind::Run, org, run, None)).await.map_err(Into::into);
    };
    set_run_state(connection, org, run, next).await
}

/// User-requested transition of a run.
#[derive(Debug, Clone, Copy)]
pub enum RunCommand {
    Pause,
    Resume,
    Cancel,
}

/// Applies a command inside the caller's system transaction.
pub async fn command_run(
    connection: &mut PgConnection,
    org: Uuid,
    run: Uuid,
    command: RunCommand,
) -> ApiResult<()> {
    let current = lock_run(connection, org, run).await?;
    let next = match command {
        RunCommand::Pause => RunState::Pausing,
        RunCommand::Resume => RunState::Running,
        RunCommand::Cancel => RunState::Cancelled,
    };
    let resumable =
        !matches!(command, RunCommand::Resume) || matches!(current, RunState::Pausing | RunState::Paused);
    if !current.can_transition_to(next) || !resumable {
        return Err(ApiError::conflict(
            "INVALID_TRANSITION",
            format!("A run in state {current} cannot do this."),
        ));
    }
    if matches!(command, RunCommand::Cancel) {
        // Clearing the lease token makes the worker's next message fail, which
        // is how it learns to close the browser.
        sqlx::query(
            "UPDATE execution_jobs SET state = 'CANCELLED', finished_at = now(), lease_token = NULL,
                    lease_expires_at = NULL, last_error = 'Cancelled by a user.'
             WHERE run_id = $1 AND state NOT IN ('SUCCEEDED','FAILED','CANCELLED')",
        )
        .bind(run)
        .execute(&mut *connection)
        .await?;
        sqlx::query(
            "UPDATE sessions SET state = 'CANCELLED', finished_at = now()
             WHERE run_id = $1 AND state IN ('PROVISIONING','RUNNING','EVALUATING')",
        )
        .bind(run)
        .execute(&mut *connection)
        .await?;
    }
    set_run_state(connection, org, run, next).await?;
    settle_run(connection, org, run).await
}

/// Seals the sandboxes of cancelled sessions. Runs after the commit; a failure
/// is harmless because cancelled sessions are never evaluated.
pub async fn seal_cancelled(state: &AppState, run: Uuid) -> ApiResult<()> {
    let rows: Vec<(Uuid, String)> = sqlx::query_as(
        "SELECT s.sandbox_id, env.application FROM sessions s
         JOIN experiment_runs r ON r.id = s.run_id JOIN experiments e ON e.id = r.experiment_id
         JOIN environments env ON env.id = e.environment_id
         WHERE s.run_id = $1 AND s.state = 'CANCELLED' AND s.sandbox_id IS NOT NULL",
    )
    .bind(run)
    .fetch_all(state.db.system())
    .await?;
    for (sandbox, application) in rows {
        if let Err(error) = state.applications.seal(&application, sandbox).await {
            tracing::warn!(%sandbox, %error, "could not seal the sandbox of a cancelled session");
        }
    }
    Ok(())
}

/// Recovers sessions whose worker disappeared.
pub async fn reap_expired_leases(state: &AppState) -> ApiResult<usize> {
    let expired: Vec<(Uuid, Uuid)> = sqlx::query_as(
        "SELECT s.id, j.lease_token FROM execution_jobs j JOIN sessions s ON s.job_id = j.id AND s.attempt = j.attempts
         WHERE j.state IN ('LEASED','RUNNING','EVALUATING') AND j.lease_expires_at < now() LIMIT 100",
    )
    .fetch_all(state.db.system())
    .await?;
    let mut recovered = 0;
    for (session_id, lease_token) in expired {
        match leased_session(state, session_id, lease_token).await {
            Ok(session) => {
                tracing::warn!(session = %session_id, "lease expired; worker stopped responding");
                fail_attempt(state, &session, "The worker stopped responding.").await?;
                recovered += 1;
            }
            Err(ApiError::Conflict { .. }) => {} // It finished in the meantime.
            Err(error) => return Err(error),
        }
    }
    Ok(recovered)
}

/// Background maintenance until `stop` is cancelled.
pub async fn maintain(state: AppState, stop: CancellationToken) {
    let mut ticks = tokio::time::interval(Duration::from_secs(5));
    ticks.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        tokio::select! {
            () = stop.cancelled() => return,
            _ = ticks.tick() => {}
        }
        if let Err(error) = reap_expired_leases(&state).await {
            tracing::error!(?error, "lease recovery failed; retrying on the next tick");
        }
        if let Err(error) =
            sqlx::query("DELETE FROM auth_sessions WHERE expires_at < now()").execute(state.db.system()).await
        {
            tracing::error!(%error, "removing expired sign-ins failed");
        }
        state.limits.sweep();
    }
}
