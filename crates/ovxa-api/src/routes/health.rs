use axum::Json;
use axum::extract::State;
use serde::Serialize;
use utoipa::ToSchema;
use utoipa_axum::router::OpenApiRouter;
use utoipa_axum::routes;

use crate::AppState;
use crate::error::{ApiError, ApiResult, ErrorBody};

pub fn router() -> OpenApiRouter<AppState> {
    OpenApiRouter::new().routes(routes!(health)).routes(routes!(ready)).routes(routes!(version))
}

/// The process is running.
#[utoipa::path(get, path = "/health", tag = "System", responses((status = 200, body = str)))]
async fn health() -> &'static str {
    "ok"
}

/// Database and artifact storage are usable.
#[utoipa::path(get, path = "/ready", tag = "System",
    responses((status = 200, body = str), (status = 503, body = ErrorBody)))]
async fn ready(State(state): State<AppState>) -> ApiResult<&'static str> {
    sqlx::query("SELECT 1")
        .execute(state.db.system())
        .await
        .map_err(|_| ApiError::Unavailable("The database is not reachable.".into()))?;
    state
        .artifacts
        .check()
        .await
        .map_err(|_| ApiError::Unavailable("Artifact storage is not usable.".into()))?;
    Ok("ready")
}

#[derive(Serialize, ToSchema)]
struct Version {
    version: &'static str,
    evaluator_version: &'static str,
}

#[utoipa::path(get, path = "/version", tag = "System", responses((status = 200, body = Version)))]
async fn version() -> Json<Version> {
    Json(Version {
        version: env!("CARGO_PKG_VERSION"),
        evaluator_version: ovxa_core::evaluation::EVALUATOR_VERSION,
    })
}
