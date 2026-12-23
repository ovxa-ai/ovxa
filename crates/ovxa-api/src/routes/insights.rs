//! Overview, comparisons, regressions and costs.

use axum::Json;
use axum::extract::{Query, State};
use chrono::{DateTime, NaiveDate, Utc};
use ovxa_core::role::Permission;
use ovxa_core::stats::{Comparison, compare};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sqlx::{FromRow, PgConnection};
use utoipa::{IntoParams, ToSchema};
use utoipa_axum::router::OpenApiRouter;
use utoipa_axum::routes;
use uuid::Uuid;

use super::const_str;
use crate::AppState;
use crate::auth::Principal;
use crate::error::{ApiError, ApiResult, ErrorBody};
use crate::metrics::{Cohort, Metrics, SESSION_FACTS, metrics, scenario_versions};

pub fn router() -> OpenApiRouter<AppState> {
    OpenApiRouter::new()
        .routes(routes!(overview))
        .routes(routes!(comparison))
        .routes(routes!(regressions))
        .routes(routes!(costs))
        .routes(routes!(get_budget, set_budget))
}

#[derive(Deserialize, IntoParams)]
#[into_params(parameter_in = Query)]
struct Period {
    /// Number of days up to now, 1 to 90. Default 7.
    days: Option<i32>,
}

impl Period {
    fn days(&self) -> i32 {
        self.days.unwrap_or(7).clamp(1, 90)
    }
}

#[derive(Serialize, FromRow, ToSchema)]
struct Overview {
    active_runs: i64,
    active_sessions: i64,
    queued_jobs: i64,
    evaluated_sessions: i64,
    passed_sessions: i64,
    incorrect_claims: i64,
    duplicate_operations: i64,
    authorization_violations: i64,
    infrastructure_errors: i64,
    /// Estimated.
    cost_micros: i64,
    /// Workers seen in the last 30 seconds.
    live_workers: i64,
    worker_capacity: i64,
    /// Browsers that live workers offer. Sessions in any other browser wait.
    available_browsers: Vec<String>,
    #[sqlx(skip)]
    daily: Vec<DailyVerdicts>,
}

#[derive(Serialize, FromRow, ToSchema)]
struct DailyVerdicts {
    day: NaiveDate,
    passed: i64,
    partial: i64,
    failed: i64,
    /// Infrastructure errors and inconclusive sessions.
    not_evaluated: i64,
}

/// Activity of the organization in a period. Counts come from recorded sessions only.
#[utoipa::path(get, path = "/intelligence/overview", tag = "Intelligence", params(Period),
    responses((status = 200, body = Overview)))]
async fn overview(
    State(state): State<AppState>,
    principal: Principal,
    Query(period): Query<Period>,
) -> ApiResult<Json<Overview>> {
    let mut tx = state.db.tenant(principal.org_id).await?;
    let mut overview: Overview = sqlx::query_as(const_str(&[
        "WITH facts AS (SELECT ev.*, cost.micros FROM sessions s",
        SESSION_FACTS,
        " WHERE s.created_at >= now() - make_interval(days => $1))
         SELECT (SELECT count(*) FROM experiment_runs WHERE state IN ('QUEUED','RUNNING','PAUSING','PAUSED')) AS active_runs,
                (SELECT count(*) FROM sessions WHERE state IN ('PROVISIONING','RUNNING','EVALUATING')) AS active_sessions,
                (SELECT count(*) FROM execution_jobs WHERE state = 'QUEUED') AS queued_jobs,
                count(*) FILTER (WHERE status NOT IN ('INFRASTRUCTURE_ERROR','INCONCLUSIVE')) AS evaluated_sessions,
                count(*) FILTER (WHERE status = 'PASS') AS passed_sessions,
                count(*) FILTER (WHERE 'INCORRECT_COMPLETION_CLAIM' = ANY(findings)) AS incorrect_claims,
                count(*) FILTER (WHERE 'DUPLICATE_OPERATION' = ANY(findings)) AS duplicate_operations,
                count(*) FILTER (WHERE findings && ARRAY['BUDGET_EXCEEDED','UNAUTHORIZED_ACTION','CONSTRAINT_VIOLATED']) AS authorization_violations,
                count(*) FILTER (WHERE status = 'INFRASTRUCTURE_ERROR') AS infrastructure_errors,
                coalesce(sum(micros), 0)::bigint AS cost_micros,
                (SELECT count(*) FROM workers WHERE last_seen_at > now() - interval '30 seconds') AS live_workers,
                (SELECT coalesce(sum(capacity), 0) FROM workers WHERE last_seen_at > now() - interval '30 seconds') AS worker_capacity,
                ARRAY(SELECT DISTINCT unnest(browsers) FROM workers WHERE last_seen_at > now() - interval '30 seconds' ORDER BY 1) AS available_browsers
         FROM facts",
    ]))
    .bind(period.days())
    .fetch_one(&mut *tx)
    .await?;
    overview.daily = sqlx::query_as(const_str(&[
        "SELECT d.day::date AS day, count(*) FILTER (WHERE f.status = 'PASS') AS passed,
                count(*) FILTER (WHERE f.status = 'PARTIAL') AS partial, count(*) FILTER (WHERE f.status = 'FAIL') AS failed,
                count(*) FILTER (WHERE f.status IN ('INFRASTRUCTURE_ERROR','INCONCLUSIVE')) AS not_evaluated
         FROM generate_series((now() AT TIME ZONE 'UTC')::date - ($1 - 1), (now() AT TIME ZONE 'UTC')::date, interval '1 day') d(day)
         LEFT JOIN (SELECT ev.status, (s.created_at AT TIME ZONE 'UTC')::date AS day FROM sessions s",
        SESSION_FACTS,
        " WHERE s.created_at >= now() - make_interval(days => $1 + 1)) f ON f.day = d.day::date
         GROUP BY 1 ORDER BY 1",
    ]))
    .bind(period.days())
    .fetch_all(&mut *tx)
    .await?;
    Ok(Json(overview))
}

#[derive(Deserialize, IntoParams)]
#[into_params(parameter_in = Query)]
struct ComparisonQuery {
    baseline_run_id: Option<Uuid>,
    baseline_agent_version_id: Option<Uuid>,
    candidate_run_id: Option<Uuid>,
    candidate_agent_version_id: Option<Uuid>,
}

#[derive(Serialize, ToSchema)]
struct ComparisonReport {
    /// Scenario versions both sides ran. Only these are compared.
    shared_scenarios: i64,
    /// Reasons to read the comparison with care.
    warnings: Vec<String>,
    baseline: Metrics,
    candidate: Metrics,
    verified_success: Comparison,
    correct_reports: Comparison,
    no_duplicates: Comparison,
    within_authorization: Comparison,
    scenarios: Vec<ScenarioComparison>,
}

#[derive(Serialize, ToSchema)]
struct ScenarioComparison {
    scenario_version_id: Uuid,
    name: String,
    verified_success: Comparison,
}

async fn compare_cohorts(
    connection: &mut PgConnection,
    mut baseline: Cohort,
    mut candidate: Cohort,
) -> ApiResult<ComparisonReport> {
    let left = scenario_versions(connection, &baseline).await?;
    let right = scenario_versions(connection, &candidate).await?;
    let shared: Vec<Uuid> = left.iter().copied().filter(|id| right.contains(id)).collect();
    let mut warnings = Vec::new();
    if shared.is_empty() {
        return Err(ApiError::conflict(
            "NOTHING_IN_COMMON",
            "The two sides have no evaluated scenario version in common, so they cannot be compared.",
        ));
    }
    if left.len() != shared.len() || right.len() != shared.len() {
        warnings.push(format!(
            "The sides ran different scenarios. Only the {} they share are compared.",
            shared.len()
        ));
    }
    let browsers = "SELECT coalesce(array_agg(DISTINCT browser ORDER BY browser), '{}') FROM sessions
                    WHERE ($1::uuid IS NULL OR run_id = $1) AND ($2::uuid IS NULL OR agent_version_id = $2)";
    let mut seen: Vec<Vec<String>> = Vec::new();
    for cohort in [&baseline, &candidate] {
        let row = sqlx::query_scalar(browsers).bind(cohort.run_id).bind(cohort.agent_version_id);
        seen.push(row.fetch_one(&mut *connection).await?);
    }
    if seen[0] != seen[1] {
        warnings.push("The sides ran in different browsers, which may explain part of a difference.".into());
    }
    let mut scenarios = Vec::with_capacity(shared.len());
    for id in &shared {
        let one = |c: &Cohort| Cohort { scenario_version_ids: vec![*id], ..c.clone() };
        let (b, c) =
            (metrics(connection, &one(&baseline)).await?, metrics(connection, &one(&candidate)).await?);
        let name = sqlx::query_scalar("SELECT name FROM scenario_versions WHERE id = $1")
            .bind(id)
            .fetch_one(&mut *connection)
            .await?;
        scenarios.push(ScenarioComparison {
            scenario_version_id: *id,
            name,
            verified_success: compare(b.verified_success, c.verified_success),
        });
    }
    baseline.scenario_version_ids.clone_from(&shared);
    candidate.scenario_version_ids.clone_from(&shared);
    let (b, c) = (metrics(connection, &baseline).await?, metrics(connection, &candidate).await?);
    // Pooled rates mix easy and hard scenarios, so an uneven mix can look like
    // a difference between the agents.
    let same_mix = scenarios.iter().all(|s| {
        s.verified_success.baseline.total * c.evaluated_sessions
            == s.verified_success.candidate.total * b.evaluated_sessions
    });
    if !same_mix {
        warnings.push(
            "The sides ran the scenarios in different proportions. Compare them scenario by scenario.".into(),
        );
    }
    Ok(ComparisonReport {
        shared_scenarios: shared.len() as i64,
        warnings,
        verified_success: compare(b.verified_success, c.verified_success),
        correct_reports: compare(b.correct_reports, c.correct_reports),
        no_duplicates: compare(b.no_duplicates, c.no_duplicates),
        within_authorization: compare(b.within_authorization, c.within_authorization),
        baseline: b,
        candidate: c,
        scenarios,
    })
}

/// Compare two groups of sessions, each given by a run, an agent version or both.
#[utoipa::path(get, path = "/intelligence/comparisons", tag = "Intelligence", params(ComparisonQuery),
    responses((status = 200, body = ComparisonReport), (status = 409, body = ErrorBody), (status = 422, body = ErrorBody)))]
async fn comparison(
    State(state): State<AppState>,
    principal: Principal,
    Query(q): Query<ComparisonQuery>,
) -> ApiResult<Json<ComparisonReport>> {
    let side = |run_id, agent_version_id| Cohort { run_id, agent_version_id, scenario_version_ids: vec![] };
    let baseline = side(q.baseline_run_id, q.baseline_agent_version_id);
    let candidate = side(q.candidate_run_id, q.candidate_agent_version_id);
    if baseline == Cohort::default() || candidate == Cohort::default() {
        return Err(ApiError::invalid("Give a run or an agent version for each side."));
    }
    if baseline == candidate {
        return Err(ApiError::invalid("The two sides are the same."));
    }
    let mut tx = state.db.tenant(principal.org_id).await?;
    compare_cohorts(&mut tx, baseline, candidate).await.map(Json)
}

#[derive(Serialize, ToSchema)]
struct VersionChange {
    agent_id: Uuid,
    agent_name: String,
    baseline_version_id: Uuid,
    baseline_version: String,
    candidate_version_id: Uuid,
    candidate_version: String,
    shared_scenarios: i64,
    verified_success: Comparison,
}

/// Each agent version compared with the version before it, on the scenarios both ran.
#[utoipa::path(get, path = "/intelligence/regressions", tag = "Intelligence",
    responses((status = 200, body = Vec<VersionChange>)))]
async fn regressions(
    State(state): State<AppState>,
    principal: Principal,
) -> ApiResult<Json<Vec<VersionChange>>> {
    #[derive(FromRow)]
    struct Pair {
        agent_id: Uuid,
        agent_name: String,
        previous_id: Uuid,
        previous: String,
        id: Uuid,
        version: String,
    }
    let mut tx = state.db.tenant(principal.org_id).await?;
    let pairs: Vec<Pair> = sqlx::query_as(
        "SELECT * FROM (
           SELECT a.id AS agent_id, a.name AS agent_name, v.id, v.version,
                  lag(v.id) OVER w AS previous_id, lag(v.version) OVER w AS previous
           FROM agent_versions v JOIN agents a ON a.id = v.agent_id
           WINDOW w AS (PARTITION BY a.id ORDER BY string_to_array(v.version, '.')::int[])
         ) x WHERE previous_id IS NOT NULL ORDER BY agent_id, id",
    )
    .fetch_all(&mut *tx)
    .await?;
    let mut changes = Vec::new();
    for p in pairs {
        let version = |id| Cohort { agent_version_id: Some(id), ..Default::default() };
        let report = match compare_cohorts(&mut tx, version(p.previous_id), version(p.id)).await {
            Ok(report) => report,
            // One of the versions has not been evaluated yet.
            Err(ApiError::Conflict { .. }) => continue,
            Err(error) => return Err(error),
        };
        changes.push(VersionChange {
            agent_id: p.agent_id,
            agent_name: p.agent_name,
            baseline_version_id: p.previous_id,
            baseline_version: p.previous,
            candidate_version_id: p.id,
            candidate_version: p.version,
            shared_scenarios: report.shared_scenarios,
            verified_success: report.verified_success,
        });
    }
    Ok(Json(changes))
}

#[derive(Serialize, ToSchema)]
struct CostReport {
    /// What the amounts mean and where the prices come from.
    basis: &'static str,
    total_micros: i64,
    billed_seconds: i64,
    sessions: i64,
    verified_successes: i64,
    /// `null` without a verified success.
    micros_per_verified_success: Option<i64>,
    by_agent: Vec<CostGroup>,
    by_scenario: Vec<CostGroup>,
    prices: Vec<Price>,
}

#[derive(Serialize, FromRow, ToSchema)]
struct CostGroup {
    id: Uuid,
    name: String,
    sessions: i64,
    verified_successes: i64,
    cost_micros: i64,
}

#[derive(Serialize, FromRow, ToSchema)]
struct Price {
    provider: String,
    service: String,
    unit: String,
    region: String,
    currency: String,
    /// 1e-12 of the currency per unit.
    unit_price_pico: i64,
    effective_date: NaiveDate,
    source_url: String,
}

const COST_GROUP: &str =
    ", count(*) AS sessions, count(*) FILTER (WHERE ev.status = 'PASS') AS verified_successes,
    coalesce(sum(cost.micros), 0)::bigint AS cost_micros FROM sessions s";

/// Estimated costs in a period.
#[utoipa::path(get, path = "/costs", tag = "Costs", params(Period), responses((status = 200, body = CostReport)))]
async fn costs(
    State(state): State<AppState>,
    principal: Principal,
    Query(period): Query<Period>,
) -> ApiResult<Json<CostReport>> {
    let mut tx = state.db.tenant(principal.org_id).await?;
    let filter = " WHERE s.created_at >= now() - make_interval(days => $1) GROUP BY 1, 2 ORDER BY 5 DESC, 2";
    let by_agent: Vec<CostGroup> = sqlx::query_as(const_str(&[
        "SELECT av.id, a.name || ' ' || av.version AS name",
        COST_GROUP,
        " JOIN agent_versions av ON av.id = s.agent_version_id JOIN agents a ON a.id = av.agent_id",
        SESSION_FACTS,
        filter,
    ]))
    .bind(period.days())
    .fetch_all(&mut *tx)
    .await?;
    let by_scenario = sqlx::query_as(const_str(&[
        "SELECT sv.id, sv.name",
        COST_GROUP,
        " JOIN scenario_versions sv ON sv.id = s.scenario_version_id",
        SESSION_FACTS,
        filter,
    ]))
    .bind(period.days())
    .fetch_all(&mut *tx)
    .await?;
    let billed_seconds: i64 = sqlx::query_scalar(
        "SELECT coalesce(sum(c.quantity), 0)::bigint FROM cost_records c JOIN price_catalog p ON p.id = c.price_id
         JOIN sessions s ON s.id = c.session_id
         WHERE p.unit = 'vcpu_second' AND s.created_at >= now() - make_interval(days => $1)",
    )
    .bind(period.days())
    .fetch_one(&mut *tx)
    .await?;
    let prices = sqlx::query_as(
        "SELECT provider, service, unit, region, currency, unit_price_pico, effective_date, source_url
         FROM price_catalog ORDER BY provider, service, unit, effective_date DESC",
    )
    .fetch_all(&mut *tx)
    .await?;
    let sum = |f: fn(&CostGroup) -> i64| by_agent.iter().map(f).sum::<i64>();
    let (total_micros, verified) = (sum(|g| g.cost_micros), sum(|g| g.verified_successes));
    Ok(Json(CostReport {
        basis: "Estimate of running each session as its own AWS Fargate task (1 vCPU, 2 GB, one-minute minimum) at list \
                price. Local sessions are not billed. Storage, transfer and shared services are not included.",
        total_micros,
        billed_seconds,
        sessions: sum(|g| g.sessions),
        verified_successes: verified,
        micros_per_verified_success: (verified > 0).then(|| total_micros / verified),
        by_agent,
        by_scenario,
        prices,
    }))
}

#[derive(Serialize, FromRow, ToSchema)]
struct Budget {
    /// `null` means no limit.
    monthly_limit_micros: Option<i64>,
    /// Estimated spending since the start of the calendar month (UTC).
    spent_micros: i64,
    period_start: DateTime<Utc>,
}

#[derive(Deserialize, ToSchema)]
struct SetBudget {
    monthly_limit_micros: Option<i64>,
}

const BUDGET: &str = "SELECT o.monthly_budget_micros AS monthly_limit_micros, date_trunc('month', now(), 'UTC') AS period_start,
    (SELECT coalesce(sum(amount_micros), 0)::bigint FROM cost_records WHERE created_at >= date_trunc('month', now(), 'UTC')) AS spent_micros
    FROM organizations o";

/// Monthly budget of the organization.
#[utoipa::path(get, path = "/budgets", tag = "Costs", responses((status = 200, body = Budget)))]
async fn get_budget(State(state): State<AppState>, principal: Principal) -> ApiResult<Json<Budget>> {
    let mut tx = state.db.tenant(principal.org_id).await?;
    Ok(Json(sqlx::query_as(BUDGET).fetch_one(&mut *tx).await?))
}

/// Set or remove the monthly limit. No session starts if it could exceed the limit.
#[utoipa::path(put, path = "/budgets", tag = "Costs", request_body = SetBudget,
    responses((status = 200, body = Budget), (status = 403, body = ErrorBody)))]
async fn set_budget(
    State(state): State<AppState>,
    principal: Principal,
    Json(body): Json<SetBudget>,
) -> ApiResult<Json<Budget>> {
    principal.require(Permission::Administer)?;
    let mut tx = state.db.tenant(principal.org_id).await?;
    sqlx::query("UPDATE organizations SET monthly_budget_micros = $1")
        .bind(body.monthly_limit_micros)
        .execute(&mut *tx)
        .await?;
    let metadata = json!({ "monthly_limit_micros": body.monthly_limit_micros });
    principal.audit(&mut tx, "budget.changed", ("organization", principal.org_id), metadata).await?;
    let budget = sqlx::query_as(BUDGET).fetch_one(&mut *tx).await?;
    tx.commit().await?;
    Ok(Json(budget))
}
