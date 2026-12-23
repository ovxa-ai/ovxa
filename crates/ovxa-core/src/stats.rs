//! Interval estimates and comparisons for proportions.
//!
//! All intervals assume independent sessions. Repetitions of a deterministic
//! agent on the same scenario are strongly correlated, so for those agents an
//! interval understates the real uncertainty. See docs/research/statistics.md.

use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

/// Two-sided 95% normal quantile.
const Z95: f64 = 1.959_963_984_540_054;
/// Below this many sessions per side no comparison is issued.
pub const MIN_COMPARISON_SAMPLE: i64 = 10;

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct Interval {
    pub low: f64,
    pub high: f64,
}

/// A proportion with its sample size and 95% Wilson score interval.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct Proportion {
    pub count: i64,
    pub total: i64,
    /// `null` when `total` is zero.
    pub rate: Option<f64>,
    pub interval: Option<Interval>,
}

impl Proportion {
    pub fn new(count: i64, total: i64) -> Self {
        if total <= 0 {
            return Self { count: 0, total: 0, rate: None, interval: None };
        }
        let count = count.clamp(0, total);
        Self { count, total, rate: Some(count as f64 / total as f64), interval: Some(wilson(count, total)) }
    }
}

fn wilson(count: i64, total: i64) -> Interval {
    let n = total as f64;
    let p = count as f64 / n;
    let z2 = Z95 * Z95;
    let denominator = 1.0 + z2 / n;
    let center = (p + z2 / (2.0 * n)) / denominator;
    let half = Z95 * (p * (1.0 - p) / n + z2 / (4.0 * n * n)).sqrt() / denominator;
    Interval { low: (center - half).clamp(0.0, p), high: (center + half).clamp(p, 1.0) }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum Verdict {
    InsufficientData,
    NoSignificantChange,
    Improvement,
    Regression,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct Comparison {
    pub baseline: Proportion,
    pub candidate: Proportion,
    /// Candidate rate minus baseline rate.
    pub difference: Option<f64>,
    /// 95% Newcombe hybrid-score interval of the difference.
    pub interval: Option<Interval>,
    pub verdict: Verdict,
}

/// Compares two independent proportions where higher is better.
pub fn compare(baseline: Proportion, candidate: Proportion) -> Comparison {
    let (Some(p1), Some(p2), Some(i1), Some(i2)) =
        (baseline.rate, candidate.rate, baseline.interval, candidate.interval)
    else {
        return Comparison {
            baseline,
            candidate,
            difference: None,
            interval: None,
            verdict: Verdict::InsufficientData,
        };
    };
    let difference = p2 - p1;
    let low = difference - ((p2 - i2.low).powi(2) + (i1.high - p1).powi(2)).sqrt();
    let high = difference + ((i2.high - p2).powi(2) + (p1 - i1.low).powi(2)).sqrt();
    let verdict = if baseline.total < MIN_COMPARISON_SAMPLE || candidate.total < MIN_COMPARISON_SAMPLE {
        Verdict::InsufficientData
    } else if high < 0.0 {
        Verdict::Regression
    } else if low > 0.0 {
        Verdict::Improvement
    } else {
        Verdict::NoSignificantChange
    };
    Comparison {
        baseline,
        candidate,
        difference: Some(difference),
        interval: Some(Interval { low, high }),
        verdict,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    fn close(a: f64, b: f64) {
        assert!((a - b).abs() < 5e-4, "{a} != {b}");
    }

    #[test]
    fn wilson_matches_published_value() {
        // Newcombe (1998), 81/263: 0.2553 to 0.3662.
        let i = Proportion::new(81, 263).interval.unwrap();
        close(i.low, 0.2553);
        close(i.high, 0.3662);
    }

    #[test]
    fn difference_matches_published_value() {
        // Newcombe (1998), 56/70 vs 48/80: difference 0.2, 0.0524 to 0.3339.
        let c = compare(Proportion::new(48, 80), Proportion::new(56, 70));
        let i = c.interval.unwrap();
        close(i.low, 0.0524);
        close(i.high, 0.3339);
        assert_eq!(c.verdict, Verdict::Improvement);
    }

    #[test]
    fn small_samples_never_produce_a_verdict() {
        let c = compare(Proportion::new(9, 9), Proportion::new(0, 9));
        assert_eq!(c.verdict, Verdict::InsufficientData);
        assert_eq!(compare(Proportion::new(0, 0), Proportion::new(5, 50)).verdict, Verdict::InsufficientData);
    }

    proptest! {
        #[test]
        fn intervals_contain_the_estimate(total in 1i64..5_000, share in 0.0f64..=1.0) {
            let p = Proportion::new((total as f64 * share) as i64, total);
            let (rate, i) = (p.rate.unwrap(), p.interval.unwrap());
            prop_assert!(0.0 <= i.low && i.low <= rate && rate <= i.high && i.high <= 1.0);
        }

        #[test]
        fn comparison_is_antisymmetric(a in 0i64..60, b in 0i64..60) {
            let (x, y) = (Proportion::new(a, 60), Proportion::new(b, 60));
            let (f, r) = (compare(x, y), compare(y, x));
            prop_assert!((f.difference.unwrap() + r.difference.unwrap()).abs() < 1e-12);
            prop_assert!((f.interval.unwrap().low + r.interval.unwrap().high).abs() < 1e-9);
        }
    }
}
