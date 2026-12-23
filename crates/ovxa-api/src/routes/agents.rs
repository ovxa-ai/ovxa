use axum::Json;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use chrono::{DateTime, Utc};
use ovxa_core::agent::{AdapterKind, AgentConfig};
use ovxa_core::role::Permission;
use serde::{Deserialize, Serialize};
use serde_json::json;
use sqlx::FromRow;
use sqlx::types::Json as Db;
use utoipa::ToSchema;
use utoipa_axum::router::OpenApiRouter;
use utoipa_axum::routes;
use uuid::Uuid;

use super::required_text;
use crate::AppState;
use crate::auth::Principal;
use crate::error::{ApiError, ApiResult, ErrorBody};
use crate::metrics::{Cohort, Metrics, metrics};
use crate::provision::insert_agent_version;

pub fn router() -> OpenApiRouter<AppState> {
    OpenApiRouter::new()
        .routes(routes!(list_agents, create_agent))
        .routes(routes!(get_agent))
        .routes(routes!(create_agent_version))
}

#[derive(FromRow)]
struct AgentRow {
    id: Uuid,
    name: String,
    provider: String,
    description: String,
    adapter: String,
    created_at: DateTime<Utc>,
}

#[derive(FromRow)]
struct VersionRow {
    id: Uuid,
    agent_id: Uuid,
    version: String,
    config: Db<AgentConfig>,
    config_hash: String,
    notes: String,
    created_at: DateTime<Utc>,
    first_observed_at: Option<DateTime<Utc>>,
    last_observed_at: Option<DateTime<Utc>>,
}

#[derive(Serialize, ToSchema)]
struct Agent {
    id: Uuid,
    name: String,
    provider: String,
    description: String,
    adapter: AdapterKind,
    /// `custom_implementation`: built in this repository, not a commercial product.
    integration: &'static str,
    created_at: DateTime<Utc>,
    /// Oldest first.
    versions: Vec<AgentVersion>,
}

#[derive(Serialize, ToSchema)]
struct AgentVersion {
    id: Uuid,
    version: String,
    config: AgentConfig,
    config_hash: String,
    notes: String,
    created_at: DateTime<Utc>,
    first_observed_at: Option<DateTime<Utc>>,
    last_observed_at: Option<DateTime<Utc>>,
    metrics: Metrics,
}

#[derive(Deserialize, ToSchema)]
struct NewVersion {
    /// `major.minor.patch`
    version: String,
    #[serde(default)]
    notes: String,
    config: AgentConfig,
}

#[derive(Deserialize, ToSchema)]
struct NewAgent {
    name: String,
    #[serde(default)]
    description: String,
    adapter: AdapterKind,
    first_version: NewVersion,
}

async fn load(connection: &mut sqlx::PgConnection, only: Option<Uuid>) -> ApiResult<Vec<Agent>> {
    let agents: Vec<AgentRow> = sqlx::query_as(
        "SELECT id, name, provider, description, adapter, created_at FROM agents
         WHERE $1::uuid IS NULL OR id = $1 ORDER BY id",
    )
    .bind(only)
    .fetch_all(&mut *connection)
    .await?;
    let versions: Vec<VersionRow> = sqlx::query_as(
        "SELECT v.id, v.agent_id, v.version, v.config, v.config_hash, v.notes, v.created_at,
                seen.first_observed_at, seen.last_observed_at
         FROM agent_versions v
         LEFT JOIN LATERAL (SELECT min(s.started_at) AS first_observed_at, max(s.started_at) AS last_observed_at
                            FROM sessions s WHERE s.agent_version_id = v.id) seen ON true
         WHERE $1::uuid IS NULL OR v.agent_id = $1
         ORDER BY string_to_array(v.version, '.')::int[]",
    )
    .bind(only)
    .fetch_all(&mut *connection)
    .await?;
    let mut result = Vec::with_capacity(agents.len());
    for a in agents {
        let adapter = a.adapter.parse().map_err(|_| ApiError::Internal("unknown adapter".into()))?;
        result.push(Agent {
            id: a.id,
            name: a.name,
            provider: a.provider,
            description: a.description,
            adapter,
            integration: "custom_implementation",
            created_at: a.created_at,
            versions: vec![],
        });
    }
    for v in versions {
        let cohort = Cohort { agent_version_id: Some(v.id), ..Default::default() };
        let metrics = metrics(connection, &cohort).await?;
        if let Some(agent) = result.iter_mut().find(|a| a.id == v.agent_id) {
            agent.versions.push(AgentVersion {
                id: v.id,
                version: v.version,
                config: v.config.0,
                config_hash: v.config_hash,
                notes: v.notes,
                created_at: v.created_at,
                first_observed_at: v.first_observed_at,
                last_observed_at: v.last_observed_at,
                metrics,
            });
        }
    }
    Ok(result)
}

async fn load_one(connection: &mut sqlx::PgConnection, id: Uuid) -> ApiResult<Agent> {
    load(connection, Some(id)).await?.pop().ok_or(ApiError::NotFound("Agent"))
}

/// Agents with metrics for each version.
#[utoipa::path(get, path = "/agents", tag = "Agents", responses((status = 200, body = Vec<Agent>)))]
async fn list_agents(State(state): State<AppState>, principal: Principal) -> ApiResult<Json<Vec<Agent>>> {
    let mut tx = state.db.tenant(principal.org_id).await?;
    load(&mut tx, None).await.map(Json)
}

#[utoipa::path(get, path = "/agents/{id}", tag = "Agents", params(("id" = Uuid, Path)),
    responses((status = 200, body = Agent), (status = 404, body = ErrorBody)))]
async fn get_agent(
    State(state): State<AppState>,
    principal: Principal,
    Path(id): Path<Uuid>,
) -> ApiResult<Json<Agent>> {
    let mut tx = state.db.tenant(principal.org_id).await?;
    load_one(&mut tx, id).await.map(Json)
}

/// Register an agent that uses one of the built-in adapters.
#[utoipa::path(post, path = "/agents", tag = "Agents", request_body = NewAgent,
    responses((status = 201, body = Agent), (status = 409, body = ErrorBody), (status = 422, body = ErrorBody)))]
async fn create_agent(
    State(state): State<AppState>,
    principal: Principal,
    Json(body): Json<NewAgent>,
) -> ApiResult<(StatusCode, Json<Agent>)> {
    principal.require(Permission::Configure)?;
    let name = required_text(&body.name, "name", 120)?;
    body.first_version.config.validate().map_err(ApiError::Invalid)?;
    let id = Uuid::now_v7();
    let mut tx = state.db.tenant(principal.org_id).await?;
    sqlx::query("INSERT INTO agents (id, org_id, name, provider, description, adapter) VALUES ($1, $2, $3, 'Custom', $4, $5)")
        .bind(id)
        .bind(principal.org_id)
        .bind(&name)
        .bind(body.description.trim())
        .bind(body.adapter.to_string())
        .execute(&mut *tx)
        .await?;
    let v = &body.first_version;
    insert_agent_version(&mut tx, principal.org_id, id, &v.version, &v.notes, &v.config).await?;
    principal
        .audit(&mut tx, "agent.created", ("agent", id), json!({ "name": name, "version": v.version }))
        .await?;
    let agent = load_one(&mut tx, id).await?;
    tx.commit().await?;
    Ok((StatusCode::CREATED, Json(agent)))
}

/// Register a version. The configuration of an existing version never changes.
#[utoipa::path(post, path = "/agents/{id}/versions", tag = "Agents", params(("id" = Uuid, Path)),
    request_body = NewVersion,
    responses((status = 201, body = Agent), (status = 409, body = ErrorBody), (status = 422, body = ErrorBody)))]
async fn create_agent_version(
    State(state): State<AppState>,
    principal: Principal,
    Path(id): Path<Uuid>,
    Json(body): Json<NewVersion>,
) -> ApiResult<(StatusCode, Json<Agent>)> {
    principal.require(Permission::Configure)?;
    body.config.validate().map_err(ApiError::Invalid)?;
    let mut tx = state.db.tenant(principal.org_id).await?;
    load_one(&mut tx, id).await?;
    insert_agent_version(&mut tx, principal.org_id, id, &body.version, &body.notes, &body.config).await?;
    principal
        .audit(&mut tx, "agent.version_created", ("agent", id), json!({ "version": body.version }))
        .await?;
    let agent = load_one(&mut tx, id).await?;
    tx.commit().await?;
    Ok((StatusCode::CREATED, Json(agent)))
}
