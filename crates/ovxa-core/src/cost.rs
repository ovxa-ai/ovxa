//! Exact cost arithmetic. Prices are integers in pico-USD (1e-12 USD) per unit
//! and amounts are integers in micro-USD (1e-6 USD). No floating point.

use serde::{Deserialize, Serialize};
use strum::{Display, EnumString};
use utoipa::ToSchema;

/// How much an amount can be trusted.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Display, EnumString, ToSchema)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
#[strum(serialize_all = "SCREAMING_SNAKE_CASE")]
pub enum CostStatus {
    /// Computed from observed usage and list prices; nobody was billed.
    Estimated,
    /// Reported by the provider that billed it.
    ProviderReported,
}

/// Resources assumed for one browser session when estimating what it would
/// cost to run as its own AWS Fargate task.
pub const SESSION_VCPU: i64 = 1;
pub const SESSION_MEMORY_GB: i64 = 2;
/// Fargate bills Linux tasks per second with a one-minute minimum.
pub const MIN_BILLED_SECONDS: i64 = 60;

#[derive(Debug, Clone, Copy)]
pub struct ComputePrices {
    pub vcpu_second_pico: i64,
    pub gb_second_pico: i64,
}

/// Rounds half up to whole micro-USD. Saturates instead of overflowing.
pub fn amount_micros(quantity: i64, unit_price_pico: i64) -> i64 {
    let pico = i128::from(quantity.max(0)) * i128::from(unit_price_pico.max(0));
    i64::try_from((pico + 500_000) / 1_000_000).unwrap_or(i64::MAX)
}

pub fn billed_seconds(duration_ms: i64) -> i64 {
    (duration_ms.max(0) + 999).div_euclid(1_000).max(MIN_BILLED_SECONDS)
}

/// Estimated cloud cost of one session of the given length.
pub fn session_cost_micros(duration_ms: i64, prices: ComputePrices) -> i64 {
    let seconds = billed_seconds(duration_ms);
    amount_micros(seconds * SESSION_VCPU, prices.vcpu_second_pico)
        .saturating_add(amount_micros(seconds * SESSION_MEMORY_GB, prices.gb_second_pico))
}

#[cfg(test)]
mod tests {
    use super::*;

    const PRICES: ComputePrices = ComputePrices { vcpu_second_pico: 11_244_000, gb_second_pico: 1_235_000 };

    #[test]
    fn short_sessions_are_billed_one_minute() {
        assert_eq!(billed_seconds(1), 60);
        assert_eq!(billed_seconds(60_001), 61);
        // 60 * 11.244 = 674.64 -> 675; 120 * 1.235 = 148.2 -> 148
        assert_eq!(session_cost_micros(4_000, PRICES), 823);
    }

    #[test]
    fn huge_quantities_saturate() {
        assert_eq!(amount_micros(i64::MAX, i64::MAX), i64::MAX);
        assert_eq!(amount_micros(-5, 10), 0);
    }
}
