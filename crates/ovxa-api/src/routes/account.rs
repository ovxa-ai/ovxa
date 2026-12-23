use axum::Json;
use axum::extract::State;
use axum::http::header::SET_COOKIE;
use axum::http::{HeaderMap, StatusCode};
use axum::response::IntoResponse;
use ovxa_core::role::{Permission, Role};
use serde::{Deserialize, Serialize};
use sqlx::FromRow;
use utoipa::ToSchema;
use utoipa_axum::router::OpenApiRouter;
use utoipa_axum::routes;
use uuid::Uuid;

use crate::AppState;
use crate::auth::{self, SESSION_COOKIE, SESSION_HOURS, SignedInUser, session_cookie};
use crate::error::{ApiError, ApiResult, ErrorBody};

pub fn router() -> OpenApiRouter<AppState> {
    OpenApiRouter::new().routes(routes!(login)).routes(routes!(logout)).routes(routes!(me))
}

#[derive(Deserialize, ToSchema)]
struct Login {
    email: String,
    password: String,
}

fn cookie(state: &AppState, value: &str, max_age_seconds: i64) -> String {
    let secure = if state.settings.secure_cookies { "; Secure" } else { "" };
    // SameSite=Strict keeps other sites from sending authenticated requests.
    format!("{SESSION_COOKIE}={value}; Path=/; HttpOnly; SameSite=Strict; Max-Age={max_age_seconds}{secure}")
}

/// Sign in. Sets the `ovxa_session` cookie.
#[utoipa::path(post, path = "/auth/login", tag = "Account", request_body = Login,
    responses((status = 204), (status = 401, body = ErrorBody), (status = 429, body = ErrorBody)))]
async fn login(State(state): State<AppState>, Json(body): Json<Login>) -> ApiResult<impl IntoResponse> {
    let (token, _) = auth::sign_in(&state, &body.email, body.password).await?;
    Ok((StatusCode::NO_CONTENT, [(SET_COOKIE, cookie(&state, &token, SESSION_HOURS * 3600))]))
}

/// Sign out and invalidate the session.
#[utoipa::path(post, path = "/auth/logout", tag = "Account", responses((status = 204)))]
async fn logout(State(state): State<AppState>, headers: HeaderMap) -> ApiResult<impl IntoResponse> {
    if let Some(token) = session_cookie(&headers) {
        auth::sign_out(&state, &token).await?;
    }
    Ok((StatusCode::NO_CONTENT, [(SET_COOKIE, cookie(&state, "", 0))]))
}

#[derive(Serialize, ToSchema)]
struct Me {
    id: Uuid,
    email: String,
    display_name: String,
    organizations: Vec<OrganizationAccess>,
}

#[derive(Serialize, ToSchema)]
struct OrganizationAccess {
    id: Uuid,
    name: String,
    role: Role,
    can_configure: bool,
    can_execute: bool,
    can_approve_budget: bool,
    can_administer: bool,
}

/// The signed-in user and what they may do in each of their organizations.
#[utoipa::path(get, path = "/auth/me", tag = "Account",
    responses((status = 200, body = Me), (status = 401, body = ErrorBody)))]
async fn me(State(state): State<AppState>, user: SignedInUser) -> ApiResult<Json<Me>> {
    #[derive(FromRow)]
    struct Row {
        id: Uuid,
        name: String,
        role: String,
    }
    let rows: Vec<Row> = sqlx::query_as(
        "SELECT o.id, o.name, m.role FROM memberships m JOIN organizations o ON o.id = m.org_id
         WHERE m.user_id = $1 ORDER BY m.created_at, o.id",
    )
    .bind(user.id)
    .fetch_all(state.db.system())
    .await?;
    let organizations = rows
        .into_iter()
        .map(|r| {
            let role: Role = r.role.parse().map_err(|_| ApiError::Internal("unknown role".into()))?;
            Ok(OrganizationAccess {
                id: r.id,
                name: r.name,
                role,
                can_configure: role.allows(Permission::Configure),
                can_execute: role.allows(Permission::Execute),
                can_approve_budget: role.allows(Permission::ApproveBudget),
                can_administer: role.allows(Permission::Administer),
            })
        })
        .collect::<ApiResult<_>>()?;
    Ok(Json(Me { id: user.id, email: user.email, display_name: user.display_name, organizations }))
}
