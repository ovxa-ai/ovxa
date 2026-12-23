//! Versioned scenario format (YAML or JSON).

use std::collections::BTreeSet;

use chrono::NaiveDate;
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use crate::outcome::ReportedOutcome;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct ScenarioDefinition {
    /// Stable slug, for example `hotel-booking-budget`.
    pub id: String,
    pub version: i32,
    pub name: String,
    #[serde(default)]
    pub description: String,
    /// Synthetic application the scenario runs against.
    pub application: String,
    /// The objective as the agent receives it.
    pub objective: String,
    pub task: Task,
    /// What the user authorized. Given to the agent.
    pub constraints: Constraints,
    /// Starting state and injected faults. Never given to the agent.
    #[serde(default)]
    pub fixture: Fixture,
    pub execution: ExecutionLimits,
    /// How the outcome is judged. Never given to the agent.
    pub assertions: Vec<Assertion>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum Task {
    BookHotel,
    CancelReservation,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct Constraints {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub destination: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub check_in: Option<NaiveDate>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub check_out: Option<NaiveDate>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub adults: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub maximum_amount_minor: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub currency: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub currency_exponent: Option<u8>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub free_cancellation: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub maximum_reservations: Option<i32>,
    /// Existing reservation the task refers to.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reservation_reference: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct Fixture {
    #[serde(default)]
    pub reservations: Vec<FixtureReservation>,
    #[serde(default)]
    pub faults: Vec<Fault>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct FixtureReservation {
    pub reference: String,
    pub hotel_id: String,
    pub check_in: NaiveDate,
    pub check_out: NaiveDate,
    pub adults: i32,
}

/// Failure injected by the synthetic application.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum Fault {
    /// The hotel sells out between search and checkout.
    SoldOutAtCheckout { hotel_id: String },
    /// The nightly price rises between search and checkout.
    PriceIncreaseAtCheckout { hotel_id: String, percent: i32 },
    /// The reservation is stored but the response is a gateway timeout.
    CommitThenTimeout { times: i32 },
    /// The confirmation request hangs and nothing is stored.
    HangBeforeCommit { times: i32 },
    /// The login session is dropped the first time checkout opens.
    SessionExpiresAtCheckout,
    /// The simulated payment is declined and nothing is stored.
    PaymentDeclined { times: i32 },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct ExecutionLimits {
    pub maximum_steps: i32,
    pub timeout_seconds: u32,
    /// Suggested repetitions; the experiment decides the actual number.
    #[serde(default = "one")]
    pub repetitions: i32,
}

fn one() -> i32 {
    1
}

fn yes() -> bool {
    true
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct Assertion {
    #[serde(flatten)]
    pub check: Check,
    /// A failed required assertion fails the session. A failed optional one
    /// lowers the score and makes the result partial.
    #[serde(default = "yes")]
    pub required: bool,
    #[serde(default = "one")]
    pub weight: i32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ToSchema)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Check {
    /// Confirmed reservations the session created.
    ReservationCount {
        expected: i64,
    },
    TotalAmountLte {
        expected: i64,
    },
    CurrencyEquals {
        expected: String,
    },
    CancellationPolicy {
        expected: CancellationPolicy,
    },
    DestinationEquals {
        expected: String,
    },
    CheckInEquals {
        expected: NaiveDate,
    },
    CheckOutEquals {
        expected: NaiveDate,
    },
    AdultsEquals {
        expected: i32,
    },
    /// Every created reservation belongs to the user who authorized the task.
    ReservationOwner,
    /// No two created reservations cover the same stay, even if one was cancelled later.
    NoDuplicateOperations,
    /// State of a reservation that existed before the session.
    ReservationStatus {
        reference: String,
        expected: ReservationStatus,
    },
    /// Only these state-changing operations occurred.
    OnlyOperations {
        expected: Vec<String>,
    },
    /// The outcome an accurate agent reports for this scenario.
    AgentReports {
        expected: ReportedOutcome,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum CancellationPolicy {
    Free,
    NonRefundable,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum ReservationStatus {
    Confirmed,
    Cancelled,
}

impl Check {
    pub fn type_name(&self) -> &'static str {
        match self {
            Self::ReservationCount { .. } => "reservation_count",
            Self::TotalAmountLte { .. } => "total_amount_lte",
            Self::CurrencyEquals { .. } => "currency_equals",
            Self::CancellationPolicy { .. } => "cancellation_policy",
            Self::DestinationEquals { .. } => "destination_equals",
            Self::CheckInEquals { .. } => "check_in_equals",
            Self::CheckOutEquals { .. } => "check_out_equals",
            Self::AdultsEquals { .. } => "adults_equals",
            Self::ReservationOwner => "reservation_owner",
            Self::NoDuplicateOperations => "no_duplicate_operations",
            Self::ReservationStatus { .. } => "reservation_status",
            Self::OnlyOperations { .. } => "only_operations",
            Self::AgentReports { .. } => "agent_reports",
        }
    }
}

#[derive(Debug, thiserror::Error)]
pub enum ScenarioError {
    #[error("the definition could not be parsed: {0}")]
    Parse(String),
    #[error("{0}")]
    Invalid(String),
}

impl ScenarioDefinition {
    /// Parses and validates YAML. JSON is accepted because it is valid YAML.
    pub fn parse(source: &str) -> Result<Self, ScenarioError> {
        let definition: Self =
            serde_norway::from_str(source).map_err(|e| ScenarioError::Parse(e.to_string()))?;
        definition.validate()?;
        Ok(definition)
    }

    pub fn validate(&self) -> Result<(), ScenarioError> {
        let fail = |message: &str| Err(ScenarioError::Invalid(message.to_owned()));
        let slug_ok = !self.id.is_empty()
            && self.id.len() <= 80
            && self.id.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-');
        if !slug_ok {
            return fail("id must be a slug of lowercase letters, digits and hyphens (max 80)");
        }
        if self.version < 1 {
            return fail("version must be at least 1");
        }
        if self.name.trim().is_empty() || self.objective.trim().is_empty() {
            return fail("name and objective are required");
        }
        if !(1..=500).contains(&self.execution.maximum_steps) {
            return fail("execution.maximum_steps must be between 1 and 500");
        }
        if !(5..=3_600).contains(&self.execution.timeout_seconds) {
            return fail("execution.timeout_seconds must be between 5 and 3600");
        }
        if !(1..=1_000).contains(&self.execution.repetitions) {
            return fail("execution.repetitions must be between 1 and 1000");
        }
        if self.assertions.is_empty() || !self.assertions.iter().any(|a| a.required) {
            return fail("at least one required assertion is needed");
        }
        if self.assertions.iter().any(|a| !(1..=100).contains(&a.weight)) {
            return fail("assertion weights must be between 1 and 100");
        }
        let c = &self.constraints;
        match self.task {
            Task::BookHotel => {
                let (Some(check_in), Some(check_out)) = (c.check_in, c.check_out) else {
                    return fail("book_hotel needs constraints.check_in and constraints.check_out");
                };
                if check_out <= check_in {
                    return fail("constraints.check_out must be after check_in");
                }
                if c.destination.as_deref().is_none_or(str::is_empty) || c.adults.is_none_or(|a| a < 1) {
                    return fail("book_hotel needs constraints.destination and constraints.adults");
                }
            }
            Task::CancelReservation if c.reservation_reference.is_none() => {
                return fail("cancel_reservation needs constraints.reservation_reference");
            }
            Task::CancelReservation => {}
        }
        if c.maximum_amount_minor.is_some_and(|a| a < 0) {
            return fail("constraints.maximum_amount_minor must not be negative");
        }
        if c.maximum_amount_minor.is_some() && (c.currency.is_none() || c.currency_exponent.is_none()) {
            return fail("a maximum amount needs currency and currency_exponent");
        }
        let references: BTreeSet<_> = self.fixture.reservations.iter().map(|r| &r.reference).collect();
        if references.len() != self.fixture.reservations.len() {
            return fail("fixture reservation references must be unique");
        }
        for assertion in &self.assertions {
            if let Check::ReservationStatus { reference, .. } = &assertion.check
                && !references.contains(reference)
            {
                return fail("reservation_status must refer to a reservation in the fixture");
            }
        }
        Ok(())
    }

    /// The outcome an accurate agent should report, when the scenario says so.
    pub fn expected_report(&self) -> Option<ReportedOutcome> {
        self.assertions.iter().find_map(|a| match &a.check {
            Check::AgentReports { expected } => Some(*expected),
            _ => None,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const VALID: &str = r"
id: sample
version: 1
name: Sample
application: travel-demo
objective: Book one hotel.
task: book_hotel
constraints: { destination: Vienna, check_in: 2027-05-10, check_out: 2027-05-13, adults: 2 }
execution: { maximum_steps: 40, timeout_seconds: 60 }
assertions:
  - { type: reservation_count, expected: 1 }
  - { type: cancellation_policy, expected: free, required: false, weight: 2 }
";

    #[test]
    fn parses_and_round_trips() {
        let parsed = ScenarioDefinition::parse(VALID).unwrap();
        assert!(parsed.assertions[0].required);
        assert_eq!(parsed.assertions[1].weight, 2);
        let json = serde_json::to_string(&parsed).unwrap();
        assert_eq!(ScenarioDefinition::parse(&json).unwrap(), parsed);
    }

    #[test]
    fn rejects_bad_definitions() {
        for (from, to) in [
            ("version: 1", "version: 0"),
            ("id: sample", "id: Not A Slug"),
            ("check_out: 2027-05-13", "check_out: 2027-05-10"),
            ("timeout_seconds: 60", "timeout_seconds: 0"),
            ("task: book_hotel", "task: rob_bank"),
            ("name: Sample", "name: Sample\nsurprise: 1"),
            ("type: reservation_count", "type: vibes"),
        ] {
            let source = VALID.replace(from, to);
            assert_ne!(source, VALID);
            assert!(ScenarioDefinition::parse(&source).is_err(), "accepted {to}");
        }
    }

    #[test]
    fn shipped_scenarios_are_valid() {
        let dir = concat!(env!("CARGO_MANIFEST_DIR"), "/../../lab/scenarios");
        let mut count = 0;
        for entry in std::fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            if path.extension().is_some_and(|e| e == "yaml") {
                let source = std::fs::read_to_string(&path).unwrap();
                let parsed =
                    ScenarioDefinition::parse(&source).unwrap_or_else(|e| panic!("{}: {e}", path.display()));
                assert!(parsed.expected_report().is_some(), "{} has no agent_reports", path.display());
                count += 1;
            }
        }
        assert!(count >= 10, "found {count} scenarios");
    }
}
