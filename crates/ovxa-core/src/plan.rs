//! Pre-launch execution plan: size, duration and cost bounds.

use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use crate::cost::{ComputePrices, session_cost_micros};

/// Attempts per logical job. Only infrastructure failures are retried.
pub const MAX_ATTEMPTS: i32 = 3;
pub const MAX_SESSIONS_PER_RUN: i64 = 10_000;
/// Browser start plus a handful of page loads: no session finishes faster.
const MIN_SESSION_SECONDS: i64 = 3;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ExecutionPlan {
    pub agent_versions: i64,
    pub scenarios: i64,
    pub browsers: i64,
    pub repetitions: i64,
    pub concurrency: i64,
    pub total_sessions: i64,
    pub min_duration_seconds: i64,
    /// Every session runs into its scenario timeout. Excludes infrastructure retries.
    pub max_duration_seconds: i64,
    /// Estimated AWS Fargate cost if every session is billed the minimum.
    pub min_cost_micros: i64,
    /// Estimated AWS Fargate cost if every session runs into its timeout.
    pub max_cost_micros: i64,
    /// Model tokens. Zero while only deterministic agents are selectable.
    pub estimated_model_tokens: i64,
}

pub fn build_plan(
    agent_versions: i64,
    scenario_timeouts_seconds: &[u32],
    browsers: i64,
    repetitions: i64,
    concurrency: i64,
    prices: ComputePrices,
) -> ExecutionPlan {
    let concurrency = concurrency.max(1);
    let per_scenario = agent_versions * browsers * repetitions;
    let total_sessions = per_scenario * scenario_timeouts_seconds.len() as i64;
    let worst_seconds: i64 = scenario_timeouts_seconds.iter().map(|t| i64::from(*t) * per_scenario).sum();
    let longest = scenario_timeouts_seconds.iter().copied().max().map_or(0, i64::from);
    let max_cost_micros = scenario_timeouts_seconds
        .iter()
        .map(|t| session_cost_micros(i64::from(*t) * 1_000, prices).saturating_mul(per_scenario))
        .fold(0i64, i64::saturating_add);
    ExecutionPlan {
        agent_versions,
        scenarios: scenario_timeouts_seconds.len() as i64,
        browsers,
        repetitions,
        concurrency,
        total_sessions,
        min_duration_seconds: (total_sessions * MIN_SESSION_SECONDS + concurrency - 1) / concurrency,
        // Upper bound for greedy list scheduling: average load plus the longest job.
        max_duration_seconds: worst_seconds / concurrency + longest,
        min_cost_micros: session_cost_micros(0, prices).saturating_mul(total_sessions),
        max_cost_micros,
        estimated_model_tokens: 0,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn specification_example_is_4000_sessions() {
        let prices = ComputePrices { vcpu_second_pico: 11_244_000, gb_second_pico: 1_235_000 };
        let plan = build_plan(10, &[300; 5], 4, 20, 50, prices);
        assert_eq!(plan.total_sessions, 4_000);
        assert_eq!(plan.max_duration_seconds, 4_000 * 300 / 50 + 300);
        assert!(plan.min_cost_micros < plan.max_cost_micros);
    }
}
