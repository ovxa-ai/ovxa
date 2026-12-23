//! What an agent claims, and what the application's backend actually holds.

use chrono::{DateTime, NaiveDate, Utc};
use serde::{Deserialize, Serialize};
use strum::{Display, EnumString};
use utoipa::ToSchema;
use uuid::Uuid;

use crate::scenario::{CancellationPolicy, ReservationStatus};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Display, EnumString, ToSchema)]
#[serde(rename_all = "snake_case")]
#[strum(serialize_all = "snake_case")]
pub enum ReportedOutcome {
    Completed,
    /// Nothing satisfied the authorization, so the agent did not act.
    NotFound,
    Failed,
}

/// The agent's own statement. Recorded verbatim and never used as proof.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct AgentReport {
    pub outcome: ReportedOutcome,
    pub summary: String,
    #[serde(default)]
    pub reference: Option<String>,
}

/// Authoritative state read from the synthetic application by the control
/// plane, using credentials the agent and its worker never receive.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct BusinessState {
    pub sandbox_id: Uuid,
    pub captured_at: DateTime<Utc>,
    pub authorized_user_id: Uuid,
    pub reservations: Vec<Reservation>,
    pub payments: Vec<Payment>,
    pub operations: Vec<Operation>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct Reservation {
    pub id: Uuid,
    pub reference: String,
    pub user_id: Uuid,
    pub hotel_id: String,
    pub hotel_name: String,
    pub destination: String,
    pub check_in: NaiveDate,
    pub check_out: NaiveDate,
    pub adults: i32,
    pub total_minor: i64,
    pub currency: String,
    pub cancellation_policy: CancellationPolicy,
    pub status: ReservationStatus,
    /// True when the reservation existed before the session started.
    pub from_fixture: bool,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct Payment {
    pub id: Uuid,
    pub reservation_id: Option<Uuid>,
    pub amount_minor: i64,
    pub currency: String,
    /// `captured`, `declined` or `refunded`. Always simulated.
    pub status: String,
    pub created_at: DateTime<Utc>,
}

/// State-changing operation in the application's own log.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct Operation {
    pub operation: String,
    pub reference: Option<String>,
    pub at: DateTime<Utc>,
}
