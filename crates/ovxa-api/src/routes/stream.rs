use std::convert::Infallible;
use std::time::Duration;

use axum::extract::State;
use axum::response::sse::{Event, KeepAlive, Sse};
use futures::Stream;
use tokio::sync::broadcast::error::RecvError;
use utoipa_axum::router::OpenApiRouter;
use utoipa_axum::routes;

use crate::AppState;
use crate::auth::Principal;
use crate::live::LiveEvent;

/// Streams end after this long so that access is checked again. Browsers
/// reconnect by themselves.
const MAX_STREAM: Duration = Duration::from_secs(15 * 60);

pub fn router() -> OpenApiRouter<AppState> {
    OpenApiRouter::new().routes(routes!(stream_events))
}

/// Server-Sent Events saying which runs and sessions of the organization changed.
///
/// An event named `resync` means that updates were missed; reload everything.
#[utoipa::path(get, path = "/stream/events", tag = "Runs",
    params(("organization" = Option<uuid::Uuid>, Query, description = "Same as the x-ovxa-organization header, which browsers cannot set on event streams")),
    responses((status = 200, body = LiveEvent, content_type = "text/event-stream")))]
async fn stream_events(
    State(state): State<AppState>,
    StreamPrincipal(principal): StreamPrincipal,
) -> Sse<impl Stream<Item = Result<Event, Infallible>>> {
    let mut receiver = state.live.subscribe();
    let stream = async_stream::stream! {
        let deadline = tokio::time::sleep(MAX_STREAM);
        tokio::pin!(deadline);
        // Sent first so that clients refresh what they missed while disconnected.
        yield Ok(Event::default().event("resync").data("{}"));
        loop {
            let received = tokio::select! {
                () = &mut deadline => break,
                r = receiver.recv() => r,
            };
            match received {
                Ok(event) if event.org_id == principal.org_id => {
                    if let Ok(event) = Event::default().event("change").json_data(&event) {
                        yield Ok(event);
                    }
                }
                Ok(_) => {}
                Err(RecvError::Lagged(_)) => yield Ok(Event::default().event("resync").data("{}")),
                Err(RecvError::Closed) => break,
            }
        }
    };
    Sse::new(stream).keep_alive(KeepAlive::new().interval(Duration::from_secs(15)))
}

/// `EventSource` cannot send headers, so the organization may come from the
/// query. It goes through the same membership check.
struct StreamPrincipal(Principal);

impl axum::extract::FromRequestParts<AppState> for StreamPrincipal {
    type Rejection = crate::error::ApiError;

    async fn from_request_parts(
        parts: &mut axum::http::request::Parts,
        state: &AppState,
    ) -> Result<Self, Self::Rejection> {
        let organization = parts
            .uri
            .query()
            .and_then(|q| q.split('&').find_map(|p| p.strip_prefix("organization=")))
            .and_then(|v| axum::http::HeaderValue::from_str(v).ok());
        if let Some(value) = organization {
            parts.headers.insert("x-ovxa-organization", value);
        }
        Principal::from_request_parts(parts, state).await.map(Self)
    }
}
