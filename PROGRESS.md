# Progress

Last updated 2026-12-23. "Verified" names what was actually run. CI repeats all of it except where noted.

## Phase 1: Foundation

| Id  | Task                                                              | Status | Where                                                  | Verified by                                                |
| --- | ----------------------------------------------------------------- | ------ | ------------------------------------------------------ | ---------------------------------------------------------- |
| F1  | Organizations, projects, roles, sign-in, API keys, audit log      | Done   | `crates/ovxa-api/src/{auth,routes/tenancy}.rs`         | Integration tests                                          |
| F2  | Tenant isolation                                                  | Done   | `database/migrations`, `crates/ovxa-storage/src/db.rs` | Integration tests, including direct SQL as the tenant role |
| F3  | OpenAPI contract and typed client                                 | Done   | `packages/api-client`                                  | Drift check                                                |
| F4  | Local stack, setup, doctor                                        | Done   | `docker-compose.yml`, `Makefile`, `scripts`            | `make dev`, `make doctor`, `make demo` on Linux            |
| F5  | CI: lint, tests, contract, images, secret and vulnerability scans | Done   | `.github`                                              | Runs on the pull request                                   |

## Phase 2: Agent Lab

| Id  | Task                                                                | Status | Where                                | Verified by                                                                               |
| --- | ------------------------------------------------------------------- | ------ | ------------------------------------ | ----------------------------------------------------------------------------------------- |
| L1  | Scheduler with leases, retries, budgets, fairness, pause and cancel | Done   | `crates/ovxa-api/src/scheduler.rs`   | Integration tests                                                                         |
| L2  | Travel application with injected faults                             | Done   | `lab/test-applications/travel`       | Tests over HTTP on PostgreSQL                                                             |
| L3  | Browser worker, recordings, network limits                          | Done   | `lab/browser-runner`                 | Unit tests; 36-session demo in Chromium                                                   |
| L4  | Reference agents                                                    | Done   | `lab/agent-adapters`                 | 36-session demo                                                                           |
| L5  | Outcome verification                                                | Done   | `crates/ovxa-core/src/evaluation.rs` | Unit and integration tests                                                                |
| L6  | Firefox and WebKit                                                  | Done   | `lab/browser-runner`                 | Reference Traveler 1.0.0 passed all 12 scenarios in each. Checked once by hand, not in CI |
| L7  | Dashboard: builder, live view, replay, comparison, costs, settings  | Done   | `apps/dashboard`                     | Browser tests on the real stack, axe in both themes                                       |
| L8  | Costs and budgets                                                   | Done   | `crates/ovxa-core/src/cost.rs`       | Unit and integration tests. Estimates only, never compared with an AWS bill               |

### Demonstrated results

`make demo`, one repetition, Chromium: Reference Traveler 1.0.0 passed 12 of 12, Reference Traveler 0.9.0 passed 8 of 12, Form Filler 0.1.0 passed 1 of 12. The failures cover budget exceeded, duplicate booking, time limit, broken constraint, unauthorized action and false success claims. The defects are deliberate, so these numbers show that the lab detects them, not how good any real agent is.

## Mystery shopper

| Id  | Task                                                                        | Status | Where                                 | Verified by                                                                     |
| --- | --------------------------------------------------------------------------- | ------ | ------------------------------------- | ------------------------------------------------------------------------------- |
| M1  | Simulated shop with a rule-based service agent and seven switchable defects | Done   | `lab/test-applications/shop`          | Unit tests                                                                      |
| M2  | Shopper: reads rules, buys, talks, waits, checks card statements            | Done   | `lab/mystery-shopper`                 | Unit tests; browser tests find each defect alone and nothing in a correct agent |
| M3  | Report in Hebrew                                                            | Done   | `lab/mystery-shopper/src/report.html` | Looked at by hand, wide in light and narrow in dark                             |

`make mystery-shopper` held 214 conversations in Chromium with six defects switched on, and 80 broke the policy. The same plan against the correct agent had 0 failures. The agent is not a language model.

Not verified: any real site or real agent. The way to buy and chat, the patterns that read the rules, and the patterns that recognize an announced refund are written for the simulated shop.

## Not verified

- macOS and Windows hosts, and ARM processors.
- AWS S3 and any cloud deployment.
- Load. The largest run so far had 36 sessions, 2 at a time.
- Long recordings. The longest session took about 30 seconds.

## Blocked

| What                         | Needs                                                                                                                |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Model-driven agent (phase 3) | An AI provider key and a spending limit from the owner                                                               |
| Cloud deployment (phase 7)   | Approval of costs, and an AWS account                                                                                |
| GitHub dependency review     | The dependency graph has to be switched on in the repository settings. Until then CI scans the lock files with Trivy |
