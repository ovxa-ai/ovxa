//! HTTP routes.

pub mod account;
pub mod agents;
pub mod artifacts;
pub mod experiments;
pub mod health;
pub mod insights;
pub mod runs;
pub mod scenarios;
pub mod sessions;
pub mod stream;
pub mod tenancy;
pub mod worker;

use std::time::Duration;

use axum::Router;
use axum::extract::DefaultBodyLimit;
use axum::http::{HeaderName, StatusCode};
use serde::{Deserialize, Serialize};
use tower_http::catch_panic::CatchPanicLayer;
use tower_http::request_id::{MakeRequestUuid, PropagateRequestIdLayer, SetRequestIdLayer};
use tower_http::timeout::TimeoutLayer;
use tower_http::trace::TraceLayer;
use utoipa::openapi::OpenApi;
use utoipa::{IntoParams, OpenApi as _, ToSchema};
use utoipa_axum::router::OpenApiRouter;
use uuid::Uuid;

use crate::AppState;
use crate::error::{ApiError, ApiResult};

const REQUEST_ID: HeaderName = HeaderName::from_static("x-request-id");
const MAX_JSON_BYTES: usize = 1024 * 1024;

/// Joins constant SQL fragments. Never pass request data to it.
pub(crate) fn const_str(parts: &[&'static str]) -> sqlx::AssertSqlSafe<String> {
    sqlx::AssertSqlSafe(parts.concat())
}

fn required_text(value: &str, field: &str, max: usize) -> ApiResult<String> {
    let value = value.trim();
    if value.is_empty() || value.chars().count() > max {
        return Err(ApiError::invalid(format!("{field} must have 1 to {max} characters.")));
    }
    Ok(value.to_owned())
}

/// One page of results, newest first.
#[derive(Debug, Serialize, ToSchema)]
pub struct Page<T> {
    pub items: Vec<T>,
    /// Pass as `cursor` to get the next page. `null` on the last page.
    pub next_cursor: Option<Uuid>,
}

/// Identifiers are UUIDv7, so ordering by id is ordering by creation time and
/// the last id of a page works as its cursor.
#[derive(Debug, Clone, Copy, Deserialize, IntoParams)]
#[into_params(parameter_in = Query)]
pub struct Paging {
    pub cursor: Option<Uuid>,
    /// 1 to 200. Default 50.
    pub limit: Option<i64>,
}

impl Paging {
    pub fn limit(self) -> i64 {
        self.limit.unwrap_or(50).clamp(1, 200)
    }

    /// Queries fetch one extra row to learn whether another page exists.
    pub fn fetch(self) -> i64 {
        self.limit() + 1
    }

    pub fn page<T>(self, mut items: Vec<T>, id: impl Fn(&T) -> Uuid) -> Page<T> {
        let limit = self.limit() as usize;
        let more = items.len() > limit;
        items.truncate(limit);
        Page { next_cursor: items.last().filter(|_| more).map(id), items }
    }
}

#[derive(utoipa::OpenApi)]
#[openapi(info(
    title = "OVXA Agent Lab API",
    description = "Evaluate AI agents against controlled business workflows and verify what actually happened.\n\nAuthenticate with the `ovxa_session` cookie or `Authorization: Bearer <api key>`. Send `x-ovxa-organization` to choose between organizations you belong to."
))]
struct ApiDoc;

fn api() -> OpenApiRouter<AppState> {
    let public = OpenApiRouter::new()
        .merge(account::router())
        .merge(tenancy::router())
        .merge(agents::router())
        .merge(scenarios::router())
        .merge(experiments::router())
        .merge(runs::router())
        .merge(sessions::router())
        .merge(artifacts::router())
        .merge(insights::router());
    OpenApiRouter::with_openapi(ApiDoc::openapi())
        .nest("/api/v1", public)
        .nest("/internal/worker/v1", worker::router())
        .layer(TimeoutLayer::with_status_code(StatusCode::SERVICE_UNAVAILABLE, Duration::from_secs(60)))
        .layer(DefaultBodyLimit::max(MAX_JSON_BYTES))
        // The stream stays open, so it must not inherit the timeout.
        .nest("/api/v1", stream::router())
        .merge(health::router())
}

pub fn openapi() -> OpenApi {
    api().split_for_parts().1
}

pub fn router(state: AppState) -> Router {
    let (router, _) = api().split_for_parts();
    let trace = TraceLayer::new_for_http().make_span_with(|request: &axum::extract::Request| {
        let id = request.headers().get(REQUEST_ID).and_then(|v| v.to_str().ok()).unwrap_or_default();
        // The query string is left out: artifact links carry signatures.
        tracing::info_span!("request", method = %request.method(), path = request.uri().path(), request_id = id)
    });
    router
        .layer(CatchPanicLayer::new())
        .layer(PropagateRequestIdLayer::new(REQUEST_ID))
        .layer(trace)
        .layer(SetRequestIdLayer::new(REQUEST_ID, MakeRequestUuid))
        .with_state(state)
}
