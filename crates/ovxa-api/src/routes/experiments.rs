use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use chrono::{DateTime, Utc};
use ovxa_core::content_hash;
use ovxa_core::plan::{ExecutionPlan, MAX_ATTEMPTS, MAX_SESSIONS_PER_RUN, build_plan};
use ovxa_core::role::Permission;
use serde::{Deserialize, Serialize};
use serde_json::json;
use sqlx::types::Json as Db;
use sqlx::{FromRow, PgConnection};
use utoipa::{IntoParams, ToSchema};
use utoipa_axum::router::OpenApiRouter;
use utoipa_axum::routes;
use uuid::Uuid;

use super::runs::{RunSummary, load_run};
use super::{Page, Paging, const_str, required_text};
use crate::AppState;
use crate::auth::Principal;
use crate::error::{ApiError, ApiResult, ErrorBody};
use crate::live::{LiveEvent, LiveKind, publish};
use crate::scheduler::compute_prices;

pub fn router() -> OpenApiRouter<AppState> {
    OpenApiRouter::new()
        .routes(routes!(list_experiments, create_experiment))
        .routes(routes!(preview_plan))
        .routes(routes!(get_experiment))
        .routes(routes!(run_experiment))
        .routes(routes!(clone_experiment))
        .routes(routes!(archive_experiment))
}

/// What to execute: every agent version runs every scenario in every browser.
#[derive(Debug, Clone, Deserialize, ToSchema)]
struct Design {
    agent_version_ids: Vec<Uuid>,
    scenario_version_ids: Vec<Uuid>,
    /// `chromium`, `firefox` or `webkit`
    browsers: Vec<String>,
    /// 1 to 1000
    repetitions: i32,
    /// 1 to 100
    concurrency: i32,
    /// Hard limit for one run in micro-USD.
    budget_micros: Option<i64>,
}

#[derive(Debug, Deserialize, ToSchema)]
struct NewExperiment {
    project_id: Uuid,
    environment_id: Uuid,
    name: String,
    #[serde(default)]
    description: String,
    #[serde(flatten)]
    design: Design,
}

#[derive(Debug, Serialize, ToSchema)]
struct PlanPreview {
    plan: ExecutionPlan,
    /// Budgets that the upper cost estimate exceeds. Launching then needs approval.
    exceeded_budgets: Vec<ExceededBudget>,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
struct ExceededBudget {
    scope: &'static str,
    limit_micros: i64,
    already_spent_micros: i64,
    estimated_max_micros: i64,
}

#[derive(Serialize, FromRow, ToSchema)]
struct ExperimentSummary {
    id: Uuid,
    project_id: Uuid,
    project_name: String,
    environment_id: Uuid,
    environment_name: String,
    name: String,
    description: String,
    browsers: Vec<String>,
    repetitions: i32,
    concurrency: i32,
    budget_micros: Option<i64>,
    cloned_from: Option<Uuid>,
    created_by: String,
    created_at: DateTime<Utc>,
    archived_at: Option<DateTime<Utc>>,
    agent_count: i64,
    scenario_count: i64,
    run_count: i64,
    /// `null` if the experiment never ran.
    last_run_state: Option<String>,
}

#[derive(Serialize, FromRow, ToSchema)]
struct SelectedAgent {
    agent_id: Uuid,
    agent_version_id: Uuid,
    name: String,
    version: String,
}

#[derive(Serialize, FromRow, ToSchema)]
struct SelectedScenario {
    scenario_id: Uuid,
    scenario_version_id: Uuid,
    name: String,
    version: i32,
}

#[derive(Serialize, ToSchema)]
struct ExperimentDetail {
    #[serde(flatten)]
    experiment: ExperimentSummary,
    agents: Vec<SelectedAgent>,
    scenarios: Vec<SelectedScenario>,
    plan: ExecutionPlan,
    exceeded_budgets: Vec<ExceededBudget>,
    /// Newest first.
    runs: Vec<RunSummary>,
}

const EXPERIMENT: &str = "SELECT e.id, e.project_id, p.name AS project_name, e.environment_id, env.name AS environment_name,
    e.name, e.description, e.browsers, e.repetitions, e.concurrency, e.budget_micros, e.cloned_from, e.created_by,
    e.created_at, e.archived_at,
    (SELECT count(*) FROM experiment_agents x WHERE x.experiment_id = e.id) AS agent_count,
    (SELECT count(*) FROM experiment_scenarios x WHERE x.experiment_id = e.id) AS scenario_count,
    (SELECT count(*) FROM experiment_runs r WHERE r.experiment_id = e.id) AS run_count,
    (SELECT r.state FROM experiment_runs r WHERE r.experiment_id = e.id ORDER BY r.number DESC LIMIT 1) AS last_run_state
    FROM experiments e JOIN projects p ON p.id = e.project_id JOIN environments env ON env.id = e.environment_id";

#[derive(Deserialize, IntoParams)]
#[into_params(parameter_in = Query)]
struct ExperimentFilter {
    project_id: Option<Uuid>,
    /// Include archived experiments.
    #[serde(default)]
    archived: bool,
    cursor: Option<Uuid>,
    limit: Option<i64>,
}

#[utoipa::path(get, path = "/experiments", tag = "Experiments", params(ExperimentFilter),
    responses((status = 200, body = Page<ExperimentSummary>)))]
async fn list_experiments(
    State(state): State<AppState>,
    principal: Principal,
    Query(filter): Query<ExperimentFilter>,
) -> ApiResult<Json<Page<ExperimentSummary>>> {
    let paging = Paging { cursor: filter.cursor, limit: filter.limit };
    let mut tx = state.db.tenant(principal.org_id).await?;
    let sql = const_str(&[
        EXPERIMENT,
        " WHERE ($1::uuid IS NULL OR e.project_id = $1) AND ($2 OR e.archived_at IS NULL)
            AND ($3::uuid IS NULL OR e.id < $3) ORDER BY e.id DESC LIMIT $4",
    ]);
    let rows: Vec<ExperimentSummary> = sqlx::query_as(sql)
        .bind(filter.project_id)
        .bind(filter.archived)
        .bind(paging.cursor)
        .bind(paging.fetch())
        .fetch_all(&mut *tx)
        .await?;
    Ok(Json(paging.page(rows, |r| r.id)))
}

/// Validates a design against the tenant's data and computes its plan.
async fn plan(connection: &mut PgConnection, design: &Design) -> ApiResult<ExecutionPlan> {
    let distinct = |ids: &[Uuid]| ids.iter().collect::<std::collections::BTreeSet<_>>().len() == ids.len();
    if design.agent_version_ids.is_empty()
        || design.scenario_version_ids.is_empty()
        || design.browsers.is_empty()
    {
        return Err(ApiError::invalid("Select at least one agent version, scenario and browser."));
    }
    if design.agent_version_ids.len() > 50 || design.scenario_version_ids.len() > 100 {
        return Err(ApiError::invalid("Select at most 50 agent versions and 100 scenarios."));
    }
    let browsers: std::collections::BTreeSet<_> = design.browsers.iter().collect();
    if !distinct(&design.agent_version_ids)
        || !distinct(&design.scenario_version_ids)
        || browsers.len() != design.browsers.len()
    {
        return Err(ApiError::invalid("Each agent version, scenario and browser can be selected once."));
    }
    if browsers.iter().any(|b| !matches!(b.as_str(), "chromium" | "firefox" | "webkit")) {
        return Err(ApiError::invalid("Browsers must be chromium, firefox or webkit."));
    }
    if !(1..=1_000).contains(&design.repetitions) || !(1..=100).contains(&design.concurrency) {
        return Err(ApiError::invalid("Repetitions must be 1 to 1000 and concurrency 1 to 100."));
    }
    if design.budget_micros.is_some_and(|b| b < 0) {
        return Err(ApiError::invalid("The budget must not be negative."));
    }
    let agents: i64 = sqlx::query_scalar("SELECT count(*) FROM agent_versions WHERE id = ANY($1)")
        .bind(&design.agent_version_ids)
        .fetch_one(&mut *connection)
        .await?;
    let timeouts: Vec<i32> = sqlx::query_scalar(
        "SELECT (definition #>> '{execution,timeout_seconds}')::int FROM scenario_versions WHERE id = ANY($1)",
    )
    .bind(&design.scenario_version_ids)
    .fetch_all(&mut *connection)
    .await?;
    if agents != design.agent_version_ids.len() as i64 || timeouts.len() != design.scenario_version_ids.len()
    {
        return Err(ApiError::invalid("A selected agent version or scenario does not exist."));
    }
    let (prices, _) = compute_prices(connection).await?;
    let timeouts: Vec<u32> = timeouts.into_iter().map(i32::unsigned_abs).collect();
    let plan = build_plan(
        agents,
        &timeouts,
        design.browsers.len() as i64,
        i64::from(design.repetitions),
        i64::from(design.concurrency),
        prices,
    );
    if plan.total_sessions > MAX_SESSIONS_PER_RUN {
        return Err(ApiError::invalid(format!(
            "This design has {} sessions. The limit is {MAX_SESSIONS_PER_RUN}.",
            plan.total_sessions
        )));
    }
    Ok(plan)
}

async fn exceeded_budgets(
    connection: &mut PgConnection,
    plan: &ExecutionPlan,
    budget: Option<i64>,
) -> ApiResult<Vec<ExceededBudget>> {
    let estimated = plan.max_cost_micros;
    let mut exceeded = Vec::new();
    if let Some(limit) = budget.filter(|b| estimated > *b) {
        exceeded.push(ExceededBudget {
            scope: "run",
            limit_micros: limit,
            already_spent_micros: 0,
            estimated_max_micros: estimated,
        });
    }
    let (limit, spent): (Option<i64>, i64) = sqlx::query_as(
        "SELECT (SELECT monthly_budget_micros FROM organizations LIMIT 1),
                (SELECT coalesce(sum(amount_micros), 0)::bigint FROM cost_records
                 WHERE created_at >= date_trunc('month', now(), 'UTC'))",
    )
    .fetch_one(connection)
    .await?;
    if let Some(limit) = limit.filter(|l| spent.saturating_add(estimated) > *l) {
        exceeded.push(ExceededBudget {
            scope: "organization_month",
            limit_micros: limit,
            already_spent_micros: spent,
            estimated_max_micros: estimated,
        });
    }
    Ok(exceeded)
}

/// Size, duration and cost bounds of a design, without saving anything.
#[utoipa::path(post, path = "/experiments/plan", tag = "Experiments", request_body = Design,
    responses((status = 200, body = PlanPreview), (status = 422, body = ErrorBody)))]
async fn preview_plan(
    State(state): State<AppState>,
    principal: Principal,
    Json(design): Json<Design>,
) -> ApiResult<Json<PlanPreview>> {
    let mut tx = state.db.tenant(principal.org_id).await?;
    let plan = plan(&mut tx, &design).await?;
    let exceeded_budgets = exceeded_budgets(&mut tx, &plan, design.budget_micros).await?;
    Ok(Json(PlanPreview { plan, exceeded_budgets }))
}

async fn insert_experiment(
    connection: &mut PgConnection,
    principal: &Principal,
    new: &NewExperiment,
    cloned_from: Option<Uuid>,
) -> ApiResult<Uuid> {
    let name = required_text(&new.name, "name", 160)?;
    plan(connection, &new.design).await?;
    let matches: bool =
        sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM environments WHERE id = $1 AND project_id = $2)")
            .bind(new.environment_id)
            .bind(new.project_id)
            .fetch_one(&mut *connection)
            .await?;
    if !matches {
        return Err(ApiError::invalid("The environment does not belong to the project."));
    }
    let foreign: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM scenario_versions v, environments e
                        WHERE v.id = ANY($1) AND e.id = $2 AND v.definition ->> 'application' <> e.application)",
    )
    .bind(&new.design.scenario_version_ids)
    .bind(new.environment_id)
    .fetch_one(&mut *connection)
    .await?;
    if foreign {
        return Err(ApiError::invalid(
            "A selected scenario targets a different application than the environment.",
        ));
    }
    let id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO experiments (id, org_id, project_id, environment_id, name, description, browsers, repetitions,
                                  concurrency, budget_micros, cloned_from, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)",
    )
    .bind(id)
    .bind(principal.org_id)
    .bind(new.project_id)
    .bind(new.environment_id)
    .bind(&name)
    .bind(new.description.trim())
    .bind(&new.design.browsers)
    .bind(new.design.repetitions)
    .bind(new.design.concurrency)
    .bind(new.design.budget_micros)
    .bind(cloned_from)
    .bind(&principal.label)
    .execute(&mut *connection)
    .await?;
    sqlx::query(
        "INSERT INTO experiment_agents (org_id, experiment_id, agent_version_id) SELECT $1, $2, unnest($3::uuid[])",
    )
    .bind(principal.org_id)
    .bind(id)
    .bind(&new.design.agent_version_ids)
    .execute(&mut *connection)
    .await?;
    sqlx::query(
        "INSERT INTO experiment_scenarios (org_id, experiment_id, scenario_version_id) SELECT $1, $2, unnest($3::uuid[])",
    )
    .bind(principal.org_id)
    .bind(id)
    .bind(&new.design.scenario_version_ids)
    .execute(&mut *connection)
    .await?;
    let metadata = json!({ "name": name, "cloned_from": cloned_from });
    principal.audit(connection, "experiment.created", ("experiment", id), metadata).await?;
    Ok(id)
}

/// Create an experiment. Its definition cannot be changed afterwards; clone it instead.
#[utoipa::path(post, path = "/experiments", tag = "Experiments", request_body = NewExperiment,
    responses((status = 201, body = ExperimentDetail), (status = 422, body = ErrorBody)))]
async fn create_experiment(
    State(state): State<AppState>,
    principal: Principal,
    Json(body): Json<NewExperiment>,
) -> ApiResult<(StatusCode, Json<ExperimentDetail>)> {
    principal.require(Permission::Execute)?;
    let mut tx = state.db.tenant(principal.org_id).await?;
    let id = insert_experiment(&mut tx, &principal, &body, None).await?;
    let created = load(&mut tx, id).await?;
    tx.commit().await?;
    Ok((StatusCode::CREATED, Json(created)))
}

async fn load(connection: &mut PgConnection, id: Uuid) -> ApiResult<ExperimentDetail> {
    let experiment: ExperimentSummary = sqlx::query_as(const_str(&[EXPERIMENT, " WHERE e.id = $1"]))
        .bind(id)
        .fetch_optional(&mut *connection)
        .await?
        .ok_or(ApiError::NotFound("Experiment"))?;
    let agents: Vec<SelectedAgent> = sqlx::query_as(
        "SELECT a.id AS agent_id, v.id AS agent_version_id, a.name, v.version
         FROM experiment_agents x JOIN agent_versions v ON v.id = x.agent_version_id JOIN agents a ON a.id = v.agent_id
         WHERE x.experiment_id = $1 ORDER BY a.id, v.id",
    )
    .bind(id)
    .fetch_all(&mut *connection)
    .await?;
    let scenarios: Vec<SelectedScenario> = sqlx::query_as(
        "SELECT v.scenario_id, v.id AS scenario_version_id, v.name, v.version
         FROM experiment_scenarios x JOIN scenario_versions v ON v.id = x.scenario_version_id
         WHERE x.experiment_id = $1 ORDER BY v.id",
    )
    .bind(id)
    .fetch_all(&mut *connection)
    .await?;
    let run_ids: Vec<Uuid> = sqlx::query_scalar(
        "SELECT id FROM experiment_runs WHERE experiment_id = $1 ORDER BY number DESC LIMIT 50",
    )
    .bind(id)
    .fetch_all(&mut *connection)
    .await?;
    let mut runs = Vec::with_capacity(run_ids.len());
    for run in run_ids {
        runs.push(load_run(connection, run).await?);
    }
    let design = Design {
        agent_version_ids: agents.iter().map(|a| a.agent_version_id).collect(),
        scenario_version_ids: scenarios.iter().map(|s| s.scenario_version_id).collect(),
        browsers: experiment.browsers.clone(),
        repetitions: experiment.repetitions,
        concurrency: experiment.concurrency,
        budget_micros: experiment.budget_micros,
    };
    let plan = plan(connection, &design).await?;
    let exceeded_budgets = exceeded_budgets(connection, &plan, experiment.budget_micros).await?;
    Ok(ExperimentDetail { experiment, agents, scenarios, plan, exceeded_budgets, runs })
}

#[utoipa::path(get, path = "/experiments/{id}", tag = "Experiments", params(("id" = Uuid, Path)),
    responses((status = 200, body = ExperimentDetail), (status = 404, body = ErrorBody)))]
async fn get_experiment(
    State(state): State<AppState>,
    principal: Principal,
    Path(id): Path<Uuid>,
) -> ApiResult<Json<ExperimentDetail>> {
    let mut tx = state.db.tenant(principal.org_id).await?;
    load(&mut tx, id).await.map(Json)
}

#[derive(Debug, Deserialize, ToSchema)]
struct Launch {
    /// Accept an estimate above a budget. Needs the owner or administrator
    /// role, and lifts budget enforcement for this run.
    #[serde(default)]
    approve_over_budget: bool,
}

/// Launch a run. Send an `Idempotency-Key` header to make retries safe.
#[utoipa::path(post, path = "/experiments/{id}/run", tag = "Experiments",
    params(("id" = Uuid, Path), ("Idempotency-Key" = Option<String>, Header)), request_body = Launch,
    responses((status = 201, body = RunSummary), (status = 200, body = RunSummary, description = "Already launched with this key"),
              (status = 409, body = ErrorBody, description = "BUDGET_APPROVAL_REQUIRED, IDEMPOTENCY_KEY_REUSED or EXPERIMENT_ARCHIVED")))]
async fn run_experiment(
    State(state): State<AppState>,
    principal: Principal,
    Path(id): Path<Uuid>,
    headers: HeaderMap,
    Json(body): Json<Launch>,
) -> ApiResult<(StatusCode, Json<RunSummary>)> {
    principal.require(Permission::Execute)?;
    let key = match headers.get("idempotency-key") {
        Some(v) => Some(
            v.to_str()
                .ok()
                .filter(|k| !k.is_empty() && k.len() <= 200)
                .ok_or_else(|| ApiError::invalid("Idempotency-Key must have 1 to 200 visible characters."))?,
        ),
        None => None,
    };
    let request_hash = content_hash(&json!({ "experiment": id, "approve": body.approve_over_budget }));

    let mut tx = state.db.tenant(principal.org_id).await?;
    // Launches of one organization are serialized: it makes the idempotency
    // check and the run number race-free.
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))")
        .bind(format!("launch:{}", principal.org_id))
        .execute(&mut *tx)
        .await?;
    if let Some(key) = key {
        let previous: Option<(String, Uuid)> =
            sqlx::query_as("SELECT request_hash, resource_id FROM idempotency_keys WHERE key = $1")
                .bind(key)
                .fetch_optional(&mut *tx)
                .await?;
        if let Some((hash, run)) = previous {
            if hash != request_hash {
                return Err(ApiError::conflict(
                    "IDEMPOTENCY_KEY_REUSED",
                    "This idempotency key was used for a different request.",
                ));
            }
            return Ok((StatusCode::OK, Json(load_run(&mut tx, run).await?)));
        }
    }

    let experiment = load(&mut tx, id).await?;
    if experiment.experiment.archived_at.is_some() {
        return Err(ApiError::conflict("EXPERIMENT_ARCHIVED", "Archived experiments cannot be launched."));
    }
    let over_budget = !experiment.exceeded_budgets.is_empty();
    if over_budget && !body.approve_over_budget {
        return Err(ApiError::Conflict {
            code: "BUDGET_APPROVAL_REQUIRED",
            message: "The upper cost estimate exceeds a budget. An owner or administrator has to approve it."
                .into(),
            details: Some(json!(experiment.exceeded_budgets)),
        });
    }
    if over_budget {
        principal.require(Permission::ApproveBudget)?;
    }

    let run = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO experiment_runs (id, org_id, project_id, experiment_id, number, state, plan, budget_micros,
                                      budget_approved_by, created_by)
         SELECT $1, $2, $3, $4, coalesce(max(number), 0) + 1, 'QUEUED', $5, $6, $7, $8
         FROM experiment_runs WHERE experiment_id = $4",
    )
    .bind(run)
    .bind(principal.org_id)
    .bind(experiment.experiment.project_id)
    .bind(id)
    .bind(Db(&experiment.plan))
    .bind(experiment.experiment.budget_micros)
    .bind(over_budget.then_some(&principal.label))
    .bind(&principal.label)
    .execute(&mut *tx)
    .await?;
    // Ordered by repetition, so partial runs still cover every combination evenly.
    sqlx::query(
        "INSERT INTO execution_jobs (id, org_id, run_id, agent_version_id, scenario_version_id, browser, repetition, max_attempts)
         SELECT uuidv7(), $1, $2, agent_version_id, scenario_version_id, browser, repetition, $4 FROM (
           SELECT a.agent_version_id, s.scenario_version_id, b.browser, n.repetition
           FROM experiments e
           JOIN experiment_agents a ON a.experiment_id = e.id
           JOIN experiment_scenarios s ON s.experiment_id = e.id
           CROSS JOIN LATERAL unnest(e.browsers) AS b(browser)
           CROSS JOIN LATERAL generate_series(1, e.repetitions) AS n(repetition)
           WHERE e.id = $3 ORDER BY n.repetition, s.scenario_version_id, a.agent_version_id, b.browser
         ) AS cells",
    )
    .bind(principal.org_id)
    .bind(run)
    .bind(id)
    .bind(MAX_ATTEMPTS)
    .execute(&mut *tx)
    .await?;
    if let Some(key) = key {
        sqlx::query(
            "INSERT INTO idempotency_keys (org_id, key, request_hash, resource_id) VALUES ($1, $2, $3, $4)",
        )
        .bind(principal.org_id)
        .bind(key)
        .bind(&request_hash)
        .bind(run)
        .execute(&mut *tx)
        .await?;
    }
    let metadata = json!({
        "experiment_id": id,
        "sessions": experiment.plan.total_sessions,
        "over_budget_approved": over_budget,
    });
    principal.audit(&mut tx, "run.launched", ("run", run), metadata).await?;
    let live = LiveEvent { kind: LiveKind::Run, org_id: principal.org_id, run_id: run, session_id: None };
    publish(&mut *tx, &live).await?;
    let summary = load_run(&mut tx, run).await?;
    tx.commit().await?;
    Ok((StatusCode::CREATED, Json(summary)))
}

#[derive(Debug, Deserialize, ToSchema)]
struct CloneRequest {
    name: String,
}

/// Copy the definition into a new experiment.
#[utoipa::path(post, path = "/experiments/{id}/clone", tag = "Experiments", params(("id" = Uuid, Path)),
    request_body = CloneRequest,
    responses((status = 201, body = ExperimentDetail), (status = 404, body = ErrorBody)))]
async fn clone_experiment(
    State(state): State<AppState>,
    principal: Principal,
    Path(id): Path<Uuid>,
    Json(body): Json<CloneRequest>,
) -> ApiResult<(StatusCode, Json<ExperimentDetail>)> {
    principal.require(Permission::Execute)?;
    let mut tx = state.db.tenant(principal.org_id).await?;
    let source = load(&mut tx, id).await?;
    let copy = NewExperiment {
        project_id: source.experiment.project_id,
        environment_id: source.experiment.environment_id,
        name: body.name,
        description: source.experiment.description,
        design: Design {
            agent_version_ids: source.agents.iter().map(|a| a.agent_version_id).collect(),
            scenario_version_ids: source.scenarios.iter().map(|s| s.scenario_version_id).collect(),
            browsers: source.experiment.browsers,
            repetitions: source.experiment.repetitions,
            concurrency: source.experiment.concurrency,
            budget_micros: source.experiment.budget_micros,
        },
    };
    let new = insert_experiment(&mut tx, &principal, &copy, Some(id)).await?;
    let created = load(&mut tx, new).await?;
    tx.commit().await?;
    Ok((StatusCode::CREATED, Json(created)))
}

/// Hide the experiment from lists and block new runs. Results stay available.
#[utoipa::path(post, path = "/experiments/{id}/archive", tag = "Experiments", params(("id" = Uuid, Path)),
    responses((status = 204), (status = 404, body = ErrorBody)))]
async fn archive_experiment(
    State(state): State<AppState>,
    principal: Principal,
    Path(id): Path<Uuid>,
) -> ApiResult<StatusCode> {
    principal.require(Permission::Execute)?;
    let mut tx = state.db.tenant(principal.org_id).await?;
    let result =
        sqlx::query("UPDATE experiments SET archived_at = coalesce(archived_at, now()) WHERE id = $1")
            .bind(id)
            .execute(&mut *tx)
            .await?;
    if result.rows_affected() == 0 {
        return Err(ApiError::NotFound("Experiment"));
    }
    principal.audit(&mut tx, "experiment.archived", ("experiment", id), json!({})).await?;
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}
