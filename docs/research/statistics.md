# Statistics

What the numbers in the dashboard mean, and what they do not.

**Rates** show a 95% Wilson score interval. It behaves well for small samples and for rates near 0 and 1, where the textbook interval does not.

**Differences** between two sides use Newcombe's interval, built from the two Wilson intervals. A comparison says "better" or "worse" only if

1. each side has at least 10 evaluated sessions, and
2. the interval of the difference excludes zero.

Otherwise it says "too few sessions" or "no clear difference". Neither means that the two sides are equal.

**What is counted.** A comparison uses only scenario versions that both sides ran. Infrastructure errors and inconclusive sessions are left out of the success rate and shown separately.

## Limits

- **Independence.** The intervals assume independent sessions. A deterministic agent does the same thing on every repetition of a scenario, so twelve scenarios with ten repetitions carry about as much information as twelve sessions, not 120. For such agents the intervals are too narrow. Prefer more scenarios over more repetitions.
- **Scope.** A rate describes the scenarios that were run. The shipped scenarios are difficult on purpose and are not a sample of real bookings.
- **Many comparisons.** A table with twelve scenarios is twelve comparisons at 95% each, without a correction. Treat a single "worse" there as a reason to look, not as proof.
- **Mix.** Pooled rates depend on how often each scenario ran. If the two sides have different proportions, the dashboard warns.

## References

- E. B. Wilson (1927), Probable inference, the law of succession, and statistical inference. _JASA_ 22.
- R. G. Newcombe (1998), Interval estimation for the difference between independent proportions: comparison of eleven methods. _Statistics in Medicine_ 17.
