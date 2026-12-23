//! Execution state machines for runs and jobs.

use serde::{Deserialize, Serialize};
use strum::{Display, EnumString};
use utoipa::ToSchema;

/// State of one run of an experiment.
///
/// The experiment definition itself is immutable; everything that changes
/// during execution lives on the run.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Display, EnumString, ToSchema)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
#[strum(serialize_all = "SCREAMING_SNAKE_CASE")]
pub enum RunState {
    Queued,
    Running,
    Pausing,
    Paused,
    Completed,
    PartiallyCompleted,
    Failed,
    Cancelled,
}

impl RunState {
    pub fn is_terminal(self) -> bool {
        matches!(
            self,
            Self::Completed | Self::PartiallyCompleted | Self::Failed | Self::Cancelled
        )
    }

    pub fn can_transition_to(self, next: Self) -> bool {
        use RunState::*;
        match self {
            Queued => matches!(next, Running | Pausing | Paused | Cancelled | PartiallyCompleted | Failed),
            Running => matches!(
                next,
                Pausing | Paused | Completed | PartiallyCompleted | Failed | Cancelled
            ),
            Pausing => matches!(
                next,
                Paused | Running | Completed | PartiallyCompleted | Failed | Cancelled
            ),
            Paused => matches!(next, Running | Cancelled),
            Completed | PartiallyCompleted | Failed | Cancelled => false,
        }
    }
}

/// State of a logical job. A job keeps its identity across retries; every
/// attempt gets its own session and its own synthetic sandbox.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Display, EnumString, ToSchema)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
#[strum(serialize_all = "SCREAMING_SNAKE_CASE")]
pub enum JobState {
    /// Waiting for a worker (possibly after a backoff delay).
    Queued,
    /// Claimed by a worker that has not reported a running browser yet.
    Leased,
    Running,
    /// The worker finished; the control plane is reading the business state.
    Evaluating,
    /// The attempt produced a verdict. The verdict itself may be FAIL.
    Succeeded,
    /// Retries were exhausted on infrastructure failures.
    Failed,
    Cancelled,
}

impl JobState {
    pub fn is_terminal(self) -> bool {
        matches!(self, Self::Succeeded | Self::Failed | Self::Cancelled)
    }

    pub fn is_active(self) -> bool {
        matches!(self, Self::Leased | Self::Running | Self::Evaluating)
    }
}

/// Final state of a run given how its jobs ended.
pub fn final_run_state(succeeded: i64, failed: i64, cancelled: i64) -> RunState {
    match (succeeded, failed, cancelled) {
        (0, 0, _) => RunState::Cancelled,
        (0, _, _) => RunState::Failed,
        (_, 0, 0) => RunState::Completed,
        _ => RunState::PartiallyCompleted,
    }
}

/// Delay before retry number `attempt` (1-based), exponential with a cap.
/// `jitter` in `[0, 1)` spreads retries over the upper half of the interval.
pub fn retry_delay_ms(attempt: u32, jitter: f64) -> i64 {
    const BASE_MS: f64 = 1_000.0;
    const CAP_MS: f64 = 60_000.0;
    let ceiling = (BASE_MS * 2f64.powi(attempt.saturating_sub(1).min(16) as i32)).min(CAP_MS);
    (ceiling * (0.5 + 0.5 * jitter.clamp(0.0, 1.0))) as i64
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn terminal_states_are_final() {
        use RunState::*;
        let all = [Queued, Running, Pausing, Paused, Completed, PartiallyCompleted, Failed, Cancelled];
        for from in all.into_iter().filter(|s| s.is_terminal()) {
            assert!(all.into_iter().all(|to| !from.can_transition_to(to)));
        }
    }

    #[test]
    fn final_state_reflects_job_outcomes() {
        assert_eq!(final_run_state(4, 0, 0), RunState::Completed);
        assert_eq!(final_run_state(3, 1, 0), RunState::PartiallyCompleted);
        assert_eq!(final_run_state(3, 0, 1), RunState::PartiallyCompleted);
        assert_eq!(final_run_state(0, 2, 0), RunState::Failed);
        assert_eq!(final_run_state(0, 0, 5), RunState::Cancelled);
    }

    #[test]
    fn retry_delay_grows_and_is_bounded() {
        assert_eq!(retry_delay_ms(1, 0.0), 500);
        assert_eq!(retry_delay_ms(1, 1.0), 1_000);
        assert_eq!(retry_delay_ms(3, 1.0), 4_000);
        assert_eq!(retry_delay_ms(40, 1.0), 60_000);
    }
}
