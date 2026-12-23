//! Client for the control API of authorized synthetic applications.

use std::collections::BTreeMap;
use std::time::Duration;

use ovxa_core::outcome::BusinessState;
use ovxa_core::scenario::Fixture;
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;
use uuid::Uuid;

#[derive(Debug, Clone)]
pub struct Application {
    pub name: String,
    /// Origin the browser opens. The only origin a session may contact.
    pub site_url: String,
    /// Control API, reachable from the control plane only.
    pub control_url: String,
    pub control_token: String,
}

/// Registry of applications that experiments may target. It is server
/// configuration, never tenant input.
pub struct Applications {
    entries: BTreeMap<String, Application>,
    http: reqwest::Client,
}

/// Synthetic login created for one session.
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct Sandbox {
    pub sandbox_id: Uuid,
    pub email: String,
    pub password: String,
}

#[derive(Debug, thiserror::Error)]
pub enum ApplicationError {
    #[error("application {0} is not registered on this server")]
    Unknown(String),
    #[error("the application's control API failed: {0}")]
    Request(#[from] reqwest::Error),
}

impl Applications {
    pub fn new(entries: impl IntoIterator<Item = (String, Application)>) -> Result<Self, reqwest::Error> {
        let http = reqwest::Client::builder().timeout(Duration::from_secs(10)).no_proxy().build()?;
        Ok(Self { entries: entries.into_iter().collect(), http })
    }

    pub fn get(&self, key: &str) -> Result<&Application, ApplicationError> {
        self.entries.get(key).ok_or_else(|| ApplicationError::Unknown(key.into()))
    }

    pub fn iter(&self) -> impl Iterator<Item = (&String, &Application)> {
        self.entries.iter()
    }

    pub async fn create_sandbox(&self, key: &str, fixture: &Fixture) -> Result<Sandbox, ApplicationError> {
        let app = self.get(key)?;
        let request = self.http.post(format!("{}/sandboxes", app.control_url)).json(fixture);
        Ok(request.bearer_auth(&app.control_token).send().await?.error_for_status()?.json().await?)
    }

    /// Ends all activity in the sandbox so its state can serve as evidence.
    pub async fn seal(&self, key: &str, sandbox: Uuid) -> Result<(), ApplicationError> {
        let app = self.get(key)?;
        let request = self.http.post(format!("{}/sandboxes/{sandbox}/seal", app.control_url));
        request.bearer_auth(&app.control_token).send().await?.error_for_status()?;
        Ok(())
    }

    pub async fn state(&self, key: &str, sandbox: Uuid) -> Result<BusinessState, ApplicationError> {
        let app = self.get(key)?;
        let request = self.http.get(format!("{}/sandboxes/{sandbox}/state", app.control_url));
        Ok(request.bearer_auth(&app.control_token).send().await?.error_for_status()?.json().await?)
    }
}
