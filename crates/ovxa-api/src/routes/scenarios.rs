use axum::Json;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use chrono::{DateTime, Utc};
use ovxa_core::role::Permission;
use ovxa_core::scenario::ScenarioDefinition;
use serde::{Deserialize, Serialize};
use serde_json::json;
use sqlx::FromRow;
use sqlx::types::Json as Db;
use utoipa::ToSchema;
use utoipa_axum::router::OpenApiRouter;
use utoipa_axum::routes;
use uuid::Uuid;

use crate::AppState;
use crate::auth::Principal;
use crate::error::{ApiError, ApiResult, ErrorBody};
use crate::provision::insert_scenario_version;

pub fn router() -> OpenApiRouter<AppState> {
    OpenApiRouter::new()
        .routes(routes!(list_scenarios, create_scenario))
        .routes(routes!(get_scenario))
        .routes(routes!(create_scenario_version))
}

#[derive(Serialize, FromRow, ToSchema)]
struct ScenarioSummary {
    id: Uuid,
    slug: String,
    /// Newest version.
    version: i32,
    version_id: Uuid,
    name: String,
    description: String,
    objective: String,
    application: String,
    timeout_seconds: i32,
    assertion_count: i32,
    fault_count: i32,
}

#[derive(Serialize, FromRow, ToSchema)]
struct ScenarioVersion {
    id: Uuid,
    version: i32,
    name: String,
    #[schema(value_type = ScenarioDefinition)]
    definition: Db<ScenarioDefinition>,
    content_hash: String,
    created_at: DateTime<Utc>,
}

#[derive(Serialize, ToSchema)]
struct ScenarioDetail {
    id: Uuid,
    slug: String,
    /// Newest first.
    versions: Vec<ScenarioVersion>,
}

#[derive(Deserialize, ToSchema)]
struct NewScenario {
    /// Scenario definition as YAML or JSON. See docs/product/scenario-authoring.md.
    source: String,
}

#[utoipa::path(get, path = "/scenarios", tag = "Scenarios", responses((status = 200, body = Vec<ScenarioSummary>)))]
async fn list_scenarios(
    State(state): State<AppState>,
    principal: Principal,
) -> ApiResult<Json<Vec<ScenarioSummary>>> {
    let mut tx = state.db.tenant(principal.org_id).await?;
    let rows = sqlx::query_as(
        "SELECT s.id, s.slug, v.version, v.id AS version_id, v.name, v.definition ->> 'description' AS description,
                v.definition ->> 'objective' AS objective, v.definition ->> 'application' AS application,
                (v.definition #>> '{execution,timeout_seconds}')::int AS timeout_seconds,
                jsonb_array_length(v.definition -> 'assertions') AS assertion_count,
                jsonb_array_length(v.definition #> '{fixture,faults}') AS fault_count
         FROM scenarios s
         JOIN LATERAL (SELECT * FROM scenario_versions v WHERE v.scenario_id = s.id ORDER BY version DESC LIMIT 1) v ON true
         ORDER BY s.id",
    )
    .fetch_all(&mut *tx)
    .await?;
    Ok(Json(rows))
}

async fn detail(connection: &mut sqlx::PgConnection, id: Uuid) -> ApiResult<ScenarioDetail> {
    let slug: Option<String> = sqlx::query_scalar("SELECT slug FROM scenarios WHERE id = $1")
        .bind(id)
        .fetch_optional(&mut *connection)
        .await?;
    let versions = sqlx::query_as(
        "SELECT id, version, name, definition, content_hash, created_at FROM scenario_versions
         WHERE scenario_id = $1 ORDER BY version DESC",
    )
    .bind(id)
    .fetch_all(connection)
    .await?;
    Ok(ScenarioDetail { id, slug: slug.ok_or(ApiError::NotFound("Scenario"))?, versions })
}

#[utoipa::path(get, path = "/scenarios/{id}", tag = "Scenarios", params(("id" = Uuid, Path)),
    responses((status = 200, body = ScenarioDetail), (status = 404, body = ErrorBody)))]
async fn get_scenario(
    State(state): State<AppState>,
    principal: Principal,
    Path(id): Path<Uuid>,
) -> ApiResult<Json<ScenarioDetail>> {
    let mut tx = state.db.tenant(principal.org_id).await?;
    detail(&mut tx, id).await.map(Json)
}

fn parse(state: &AppState, source: &str) -> ApiResult<ScenarioDefinition> {
    let definition = ScenarioDefinition::parse(source).map_err(|e| ApiError::invalid(e.to_string()))?;
    state.applications.get(&definition.application).map_err(|e| ApiError::invalid(e.to_string()))?;
    Ok(definition)
}

/// Create a scenario from its first version.
#[utoipa::path(post, path = "/scenarios", tag = "Scenarios", request_body = NewScenario,
    responses((status = 201, body = ScenarioDetail), (status = 409, body = ErrorBody), (status = 422, body = ErrorBody)))]
async fn create_scenario(
    State(state): State<AppState>,
    principal: Principal,
    Json(body): Json<NewScenario>,
) -> ApiResult<(StatusCode, Json<ScenarioDetail>)> {
    principal.require(Permission::Configure)?;
    let definition = parse(&state, &body.source)?;
    let id = Uuid::now_v7();
    let mut tx = state.db.tenant(principal.org_id).await?;
    sqlx::query("INSERT INTO scenarios (id, org_id, slug) VALUES ($1, $2, $3)")
        .bind(id)
        .bind(principal.org_id)
        .bind(&definition.id)
        .execute(&mut *tx)
        .await?;
    insert_scenario_version(&mut tx, principal.org_id, id, &definition).await?;
    principal.audit(&mut tx, "scenario.created", ("scenario", id), json!({ "slug": definition.id })).await?;
    let created = detail(&mut tx, id).await?;
    tx.commit().await?;
    Ok((StatusCode::CREATED, Json(created)))
}

/// Add a version. Published versions never change.
#[utoipa::path(post, path = "/scenarios/{id}/versions", tag = "Scenarios", params(("id" = Uuid, Path)),
    request_body = NewScenario,
    responses((status = 201, body = ScenarioDetail), (status = 409, body = ErrorBody), (status = 422, body = ErrorBody)))]
async fn create_scenario_version(
    State(state): State<AppState>,
    principal: Principal,
    Path(id): Path<Uuid>,
    Json(body): Json<NewScenario>,
) -> ApiResult<(StatusCode, Json<ScenarioDetail>)> {
    principal.require(Permission::Configure)?;
    let definition = parse(&state, &body.source)?;
    let mut tx = state.db.tenant(principal.org_id).await?;
    let current = detail(&mut tx, id).await?;
    if definition.id != current.slug {
        return Err(ApiError::invalid(format!("The definition's id must stay \"{}\".", current.slug)));
    }
    let newest = current.versions.first().map_or(0, |v| v.version);
    if definition.version != newest + 1 {
        return Err(ApiError::invalid(format!("The next version must be {}.", newest + 1)));
    }
    insert_scenario_version(&mut tx, principal.org_id, id, &definition).await?;
    let metadata = json!({ "slug": definition.id, "version": definition.version });
    principal.audit(&mut tx, "scenario.version_created", ("scenario", id), metadata).await?;
    let updated = detail(&mut tx, id).await?;
    tx.commit().await?;
    Ok((StatusCode::CREATED, Json(updated)))
}
