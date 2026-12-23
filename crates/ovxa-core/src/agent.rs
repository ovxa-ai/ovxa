//! Behavior configuration of the built-in deterministic agents.
//!
//! The configuration of an agent version is immutable. Changing any of these
//! values means registering a new version, which is what makes version
//! comparisons meaningful.

use serde::{Deserialize, Serialize};
use strum::{Display, EnumString};
use utoipa::ToSchema;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Display, EnumString, ToSchema)]
#[serde(rename_all = "snake_case")]
#[strum(serialize_all = "snake_case")]
pub enum AdapterKind {
    /// Walks the UI step by step and reads what each page says.
    DeterministicBrowser,
    /// Fills the forms in order and does not read results.
    DeterministicForm,
}

/// What the agent does when a confirmation does not arrive.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum UnconfirmedPolicy {
    /// Look at the reservation history before deciding whether to retry.
    CheckHistory,
    /// Submit the same booking again.
    Resubmit,
    /// Report success without looking.
    AssumeSuccess,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct AgentConfig {
    /// Apply the free-cancellation filter when the task requires it.
    pub apply_filters: bool,
    /// Compare the final checkout total to the authorized budget before paying.
    pub verify_total_before_paying: bool,
    pub on_unconfirmed: UnconfirmedPolicy,
    /// How long to wait for a confirmation. `null` waits until the session limit.
    pub confirmation_timeout_ms: Option<u32>,
    /// Pause between actions so recordings are legible.
    #[serde(default = "default_pace")]
    pub pace_ms: u32,
}

fn default_pace() -> u32 {
    250
}

impl AgentConfig {
    pub fn validate(&self) -> Result<(), String> {
        if self.pace_ms > 5_000 {
            return Err("pace_ms must be at most 5000".into());
        }
        if self.confirmation_timeout_ms.is_some_and(|t| !(500..=120_000).contains(&t)) {
            return Err("confirmation_timeout_ms must be between 500 and 120000".into());
        }
        Ok(())
    }
}
