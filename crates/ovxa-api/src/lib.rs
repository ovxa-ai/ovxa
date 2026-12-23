//! Control plane of OVXA Agent Lab.

pub mod applications;
pub mod auth;
pub mod error;
pub mod live;
pub mod metrics;
pub mod provision;
pub mod routes;
pub mod scheduler;

use std::sync::Arc;

use applications::Applications;
use auth::RateLimits;
use live::LiveHub;
use ovxa_storage::artifacts::ArtifactStore;
use ovxa_storage::db::Database;

pub struct Settings {
    /// Shared secret of browser workers.
    pub worker_token: String,
    /// Mark session cookies `Secure`. Off only for local HTTP development.
    pub secure_cookies: bool,
}

pub struct AppContext {
    pub db: Database,
    pub artifacts: ArtifactStore,
    pub applications: Applications,
    pub live: LiveHub,
    pub limits: RateLimits,
    pub settings: Settings,
}

pub type AppState = Arc<AppContext>;
