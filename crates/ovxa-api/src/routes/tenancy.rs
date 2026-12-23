//! Organizations, projects, environments, members, API keys and the audit log.

use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use chrono::{DateTime, Utc};
use ovxa_core::role::Permission;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::FromRow;
use utoipa::ToSchema;
use utoipa_axum::router::OpenApiRouter;
use utoipa_axum::routes;
use uuid::Uuid;

use super::{Page, Paging, const_str, required_text};
use crate::AppState;
use crate::auth::{ActorKind, Principal, SignedInUser, hash_token, new_api_key};
use crate::error::{ApiError, ApiResult, ErrorBody};
use crate::provision;

pub fn router() -> OpenApiRouter<AppState> {
    OpenApiRouter::new()
        .routes(routes!(list_organizations, create_organization))
        .routes(routes!(list_projects, create_project))
        .routes(routes!(get_project))
        .routes(routes!(list_environments, create_environment))
        .routes(routes!(list_applications))
        .routes(routes!(list_members))
        .routes(routes!(list_api_keys, create_api_key))
        .routes(routes!(revoke_api_key))
        .routes(routes!(list_audit_logs))
}

#[derive(Serialize, FromRow, ToSchema)]
struct Organization {
    id: Uuid,
    name: String,
    slug: String,
    max_concurrency: i32,
    created_at: DateTime<Utc>,
}

#[derive(Deserialize, ToSchema)]
struct NewOrganization {
    name: String,
    /// Lowercase letters, digits and hyphens. Unique on this server.
    slug: String,
}

/// Organizations the signed-in user belongs to.
#[utoipa::path(get, path = "/organizations", tag = "Tenancy", responses((status = 200, body = Vec<Organization>)))]
async fn list_organizations(
    State(state): State<AppState>,
    user: SignedInUser,
) -> ApiResult<Json<Vec<Organization>>> {
    let rows = sqlx::query_as(
        "SELECT o.id, o.name, o.slug, o.max_concurrency, o.created_at
         FROM organizations o JOIN memberships m ON m.org_id = o.id WHERE m.user_id = $1 ORDER BY o.name",
    )
    .bind(user.id)
    .fetch_all(state.db.system())
    .await?;
    Ok(Json(rows))
}

/// Create an organization with the reference agents and scenarios. The caller becomes its owner.
#[utoipa::path(post, path = "/organizations", tag = "Tenancy", request_body = NewOrganization,
    responses((status = 201, body = Organization), (status = 409, body = ErrorBody)))]
async fn create_organization(
    State(state): State<AppState>,
    user: SignedInUser,
    Json(body): Json<NewOrganization>,
) -> ApiResult<(StatusCode, Json<Organization>)> {
    let name = required_text(&body.name, "name", 120)?;
    let mut tx = state.db.system().begin().await?;
    let id = provision::create_organization(&mut tx, &name, &body.slug, user.id).await?;
    let organization =
        sqlx::query_as("SELECT id, name, slug, max_concurrency, created_at FROM organizations WHERE id = $1")
            .bind(id)
            .fetch_one(&mut *tx)
            .await?;
    tx.commit().await?;
    Ok((StatusCode::CREATED, Json(organization)))
}

#[derive(Serialize, FromRow, ToSchema)]
struct Project {
    id: Uuid,
    name: String,
    description: String,
    experiment_count: i64,
    created_at: DateTime<Utc>,
}

#[derive(Deserialize, ToSchema)]
struct NewProject {
    name: String,
    #[serde(default)]
    description: String,
}

const PROJECT: &str = "SELECT p.id, p.name, p.description, p.created_at,
    (SELECT count(*) FROM experiments e WHERE e.project_id = p.id) AS experiment_count FROM projects p";

#[utoipa::path(get, path = "/projects", tag = "Tenancy", responses((status = 200, body = Vec<Project>)))]
async fn list_projects(State(state): State<AppState>, principal: Principal) -> ApiResult<Json<Vec<Project>>> {
    let mut tx = state.db.tenant(principal.org_id).await?;
    let rows = sqlx::query_as(const_str(&[PROJECT, " ORDER BY p.name"])).fetch_all(&mut *tx).await?;
    Ok(Json(rows))
}

#[utoipa::path(get, path = "/projects/{id}", tag = "Tenancy", params(("id" = Uuid, Path)),
    responses((status = 200, body = Project), (status = 404, body = ErrorBody)))]
async fn get_project(
    State(state): State<AppState>,
    principal: Principal,
    Path(id): Path<Uuid>,
) -> ApiResult<Json<Project>> {
    let mut tx = state.db.tenant(principal.org_id).await?;
    let row =
        sqlx::query_as(const_str(&[PROJECT, " WHERE p.id = $1"])).bind(id).fetch_optional(&mut *tx).await?;
    row.map(Json).ok_or(ApiError::NotFound("Project"))
}

/// Create a project with one environment for each registered application.
#[utoipa::path(post, path = "/projects", tag = "Tenancy", request_body = NewProject,
    responses((status = 201, body = Project), (status = 409, body = ErrorBody)))]
async fn create_project(
    State(state): State<AppState>,
    principal: Principal,
    Json(body): Json<NewProject>,
) -> ApiResult<(StatusCode, Json<Project>)> {
    principal.require(Permission::Configure)?;
    let name = required_text(&body.name, "name", 120)?;
    let id = Uuid::now_v7();
    let mut tx = state.db.tenant(principal.org_id).await?;
    sqlx::query(
        "INSERT INTO projects (id, org_id, workspace_id, name, description)
         SELECT $1, $2, id, $3, $4 FROM workspaces ORDER BY created_at LIMIT 1",
    )
    .bind(id)
    .bind(principal.org_id)
    .bind(&name)
    .bind(body.description.trim())
    .execute(&mut *tx)
    .await?;
    for (key, application) in state.applications.iter() {
        insert_environment(&mut tx, principal.org_id, id, &application.name, key).await?;
    }
    principal.audit(&mut tx, "project.created", ("project", id), json!({ "name": name })).await?;
    let row = sqlx::query_as(const_str(&[PROJECT, " WHERE p.id = $1"])).bind(id).fetch_one(&mut *tx).await?;
    tx.commit().await?;
    Ok((StatusCode::CREATED, Json(row)))
}

async fn insert_environment(
    connection: &mut sqlx::PgConnection,
    org: Uuid,
    project: Uuid,
    name: &str,
    application: &str,
) -> ApiResult<Uuid> {
    let id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO environments (id, org_id, project_id, name, application) VALUES ($1, $2, $3, $4, $5)",
    )
    .bind(id)
    .bind(org)
    .bind(project)
    .bind(name)
    .bind(application)
    .execute(connection)
    .await?;
    Ok(id)
}

#[derive(Serialize, ToSchema)]
struct ApplicationInfo {
    key: String,
    name: String,
    site_url: String,
}

/// Synthetic applications this server is authorized to test.
#[utoipa::path(get, path = "/applications", tag = "Tenancy", responses((status = 200, body = Vec<ApplicationInfo>)))]
async fn list_applications(
    State(state): State<AppState>,
    _principal: Principal,
) -> Json<Vec<ApplicationInfo>> {
    let info = |(key, a): (&String, &crate::applications::Application)| ApplicationInfo {
        key: key.clone(),
        name: a.name.clone(),
        site_url: a.site_url.clone(),
    };
    Json(state.applications.iter().map(info).collect())
}

#[derive(Serialize, FromRow, ToSchema)]
struct Environment {
    id: Uuid,
    project_id: Uuid,
    name: String,
    application: String,
    created_at: DateTime<Utc>,
}

#[derive(Deserialize, ToSchema)]
struct NewEnvironment {
    project_id: Uuid,
    name: String,
    /// Key of a registered application, see `/applications`.
    application: String,
}

#[utoipa::path(get, path = "/environments", tag = "Tenancy", responses((status = 200, body = Vec<Environment>)))]
async fn list_environments(
    State(state): State<AppState>,
    principal: Principal,
) -> ApiResult<Json<Vec<Environment>>> {
    let mut tx = state.db.tenant(principal.org_id).await?;
    let rows = sqlx::query_as(
        "SELECT id, project_id, name, application, created_at FROM environments ORDER BY name, id",
    )
    .fetch_all(&mut *tx)
    .await?;
    Ok(Json(rows))
}

#[utoipa::path(post, path = "/environments", tag = "Tenancy", request_body = NewEnvironment,
    responses((status = 201, body = Environment), (status = 422, body = ErrorBody)))]
async fn create_environment(
    State(state): State<AppState>,
    principal: Principal,
    Json(body): Json<NewEnvironment>,
) -> ApiResult<(StatusCode, Json<Environment>)> {
    principal.require(Permission::Configure)?;
    let name = required_text(&body.name, "name", 120)?;
    state.applications.get(&body.application).map_err(|e| ApiError::invalid(e.to_string()))?;
    let mut tx = state.db.tenant(principal.org_id).await?;
    let id = insert_environment(&mut tx, principal.org_id, body.project_id, &name, &body.application).await?;
    principal.audit(&mut tx, "environment.created", ("environment", id), json!({ "name": name })).await?;
    let row = sqlx::query_as(
        "SELECT id, project_id, name, application, created_at FROM environments WHERE id = $1",
    )
    .bind(id)
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok((StatusCode::CREATED, Json(row)))
}

#[derive(Serialize, FromRow, ToSchema)]
struct Member {
    user_id: Uuid,
    email: String,
    display_name: String,
    role: String,
    created_at: DateTime<Utc>,
}

#[utoipa::path(get, path = "/members", tag = "Tenancy", responses((status = 200, body = Vec<Member>)))]
async fn list_members(State(state): State<AppState>, principal: Principal) -> ApiResult<Json<Vec<Member>>> {
    let mut tx = state.db.tenant(principal.org_id).await?;
    let rows = sqlx::query_as(
        "SELECT m.user_id, u.email, u.display_name, m.role, m.created_at
         FROM memberships m JOIN users u ON u.id = m.user_id ORDER BY u.email",
    )
    .fetch_all(&mut *tx)
    .await?;
    Ok(Json(rows))
}

#[derive(Serialize, FromRow, ToSchema)]
struct ApiKey {
    id: Uuid,
    name: String,
    /// First characters, to recognize the key.
    prefix: String,
    role: String,
    created_at: DateTime<Utc>,
    expires_at: Option<DateTime<Utc>>,
    revoked_at: Option<DateTime<Utc>>,
    last_used_at: Option<DateTime<Utc>>,
}

#[derive(Clone, Copy, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
enum ApiKeyRole {
    ServiceAccount,
    Viewer,
}

#[derive(Deserialize, ToSchema)]
struct NewApiKey {
    name: String,
    role: ApiKeyRole,
    /// Days until the key stops working, 1 to 365.
    expires_in_days: i64,
}

#[derive(Serialize, ToSchema)]
struct CreatedApiKey {
    id: Uuid,
    /// Shown once. Only a hash is stored.
    token: String,
}

#[utoipa::path(get, path = "/api-keys", tag = "Tenancy", responses((status = 200, body = Vec<ApiKey>)))]
async fn list_api_keys(State(state): State<AppState>, principal: Principal) -> ApiResult<Json<Vec<ApiKey>>> {
    principal.require(Permission::Administer)?;
    let mut tx = state.db.tenant(principal.org_id).await?;
    let rows = sqlx::query_as(
        "SELECT id, name, prefix, role, created_at, expires_at, revoked_at, last_used_at FROM api_keys ORDER BY id DESC",
    )
    .fetch_all(&mut *tx)
    .await?;
    Ok(Json(rows))
}

#[utoipa::path(post, path = "/api-keys", tag = "Tenancy", request_body = NewApiKey,
    responses((status = 201, body = CreatedApiKey), (status = 403, body = ErrorBody)))]
async fn create_api_key(
    State(state): State<AppState>,
    principal: Principal,
    Json(body): Json<NewApiKey>,
) -> ApiResult<(StatusCode, Json<CreatedApiKey>)> {
    principal.require(Permission::Administer)?;
    if principal.kind != ActorKind::User {
        return Err(ApiError::Forbidden("Only a person can create API keys.".into()));
    }
    let name = required_text(&body.name, "name", 120)?;
    if !(1..=365).contains(&body.expires_in_days) {
        return Err(ApiError::invalid("expires_in_days must be between 1 and 365."));
    }
    let (id, token) = (Uuid::now_v7(), new_api_key());
    let role = match body.role {
        ApiKeyRole::ServiceAccount => "service_account",
        ApiKeyRole::Viewer => "viewer",
    };
    let mut tx = state.db.tenant(principal.org_id).await?;
    sqlx::query(
        "INSERT INTO api_keys (id, org_id, name, prefix, token_hash, role, created_by, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
    )
    .bind(id)
    .bind(principal.org_id)
    .bind(&name)
    .bind(&token[..10])
    .bind(hash_token(&token))
    .bind(role)
    .bind(principal.id)
    .bind(Utc::now() + chrono::Duration::days(body.expires_in_days))
    .execute(&mut *tx)
    .await?;
    principal
        .audit(&mut tx, "api_key.created", ("api_key", id), json!({ "name": name, "role": role }))
        .await?;
    tx.commit().await?;
    Ok((StatusCode::CREATED, Json(CreatedApiKey { id, token })))
}

#[utoipa::path(delete, path = "/api-keys/{id}", tag = "Tenancy", params(("id" = Uuid, Path)),
    responses((status = 204), (status = 404, body = ErrorBody)))]
async fn revoke_api_key(
    State(state): State<AppState>,
    principal: Principal,
    Path(id): Path<Uuid>,
) -> ApiResult<StatusCode> {
    principal.require(Permission::Administer)?;
    let mut tx = state.db.tenant(principal.org_id).await?;
    let result = sqlx::query("UPDATE api_keys SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL")
        .bind(id)
        .execute(&mut *tx)
        .await?;
    if result.rows_affected() == 0 {
        return Err(ApiError::NotFound("Active API key"));
    }
    principal.audit(&mut tx, "api_key.revoked", ("api_key", id), json!({})).await?;
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Serialize, FromRow, ToSchema)]
struct AuditLog {
    id: Uuid,
    actor_type: String,
    actor_label: String,
    action: String,
    target_type: String,
    target_id: Option<Uuid>,
    #[schema(value_type = Object)]
    metadata: Value,
    request_id: Option<String>,
    created_at: DateTime<Utc>,
}

#[utoipa::path(get, path = "/audit-logs", tag = "Tenancy", params(Paging),
    responses((status = 200, body = Page<AuditLog>)))]
async fn list_audit_logs(
    State(state): State<AppState>,
    principal: Principal,
    Query(paging): Query<Paging>,
) -> ApiResult<Json<Page<AuditLog>>> {
    principal.require(Permission::Administer)?;
    let mut tx = state.db.tenant(principal.org_id).await?;
    let rows: Vec<AuditLog> = sqlx::query_as(
        "SELECT id, actor_type, actor_label, action, target_type, target_id, metadata, request_id, created_at
         FROM audit_logs WHERE $1::uuid IS NULL OR id < $1 ORDER BY id DESC LIMIT $2",
    )
    .bind(paging.cursor)
    .bind(paging.fetch())
    .fetch_all(&mut *tx)
    .await?;
    Ok(Json(paging.page(rows, |r| r.id)))
}
