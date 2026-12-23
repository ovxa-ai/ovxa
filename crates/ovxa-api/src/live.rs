//! Live updates: PostgreSQL NOTIFY fanned out to Server-Sent Event streams.

use serde::{Deserialize, Serialize};
use sqlx::PgExecutor;
use sqlx::postgres::PgListener;
use tokio::sync::broadcast;
use tokio_util::sync::CancellationToken;
use utoipa::ToSchema;
use uuid::Uuid;

const CHANNEL: &str = "ovxa_live";

/// Says what changed, not how. Clients fetch the new state through the normal
/// API, so the stream cannot leak data that a request would not return.
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct LiveEvent {
    #[serde(rename = "type")]
    pub kind: LiveKind,
    pub org_id: Uuid,
    pub run_id: Uuid,
    pub session_id: Option<Uuid>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub enum LiveKind {
    #[serde(rename = "run.updated")]
    Run,
    #[serde(rename = "session.updated")]
    Session,
}

#[derive(Clone)]
pub struct LiveHub(broadcast::Sender<LiveEvent>);

impl Default for LiveHub {
    fn default() -> Self {
        Self(broadcast::channel(1_024).0)
    }
}

impl LiveHub {
    pub fn subscribe(&self) -> broadcast::Receiver<LiveEvent> {
        self.0.subscribe()
    }

    /// Forwards database notifications until `stop` is cancelled. `PgListener`
    /// reconnects by itself after connection loss.
    pub async fn listen(self, pool: sqlx::PgPool, stop: CancellationToken) -> Result<(), sqlx::Error> {
        let mut listener = PgListener::connect_with(&pool).await?;
        listener.listen(CHANNEL).await?;
        loop {
            let notification = tokio::select! {
                () = stop.cancelled() => return Ok(()),
                n = listener.recv() => n,
            };
            match notification {
                Ok(n) => match serde_json::from_str(n.payload()) {
                    // No receivers is fine: nobody has a dashboard open.
                    Ok(event) => drop(self.0.send(event)),
                    Err(error) => tracing::warn!(%error, "ignored malformed live event"),
                },
                Err(error) => {
                    tracing::warn!(%error, "live event listener interrupted");
                    tokio::time::sleep(std::time::Duration::from_secs(1)).await;
                }
            }
        }
    }
}

/// Publishes when the surrounding transaction commits.
pub async fn publish(executor: impl PgExecutor<'_>, event: &LiveEvent) -> Result<(), sqlx::Error> {
    let payload = serde_json::to_string(event).map_err(|e| sqlx::Error::Encode(e.into()))?;
    sqlx::query("SELECT pg_notify($1, $2)").bind(CHANNEL).bind(payload).execute(executor).await.map(drop)
}
