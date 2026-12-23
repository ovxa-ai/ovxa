# Next steps

In order. Phase 3 is the first that needs something from the owner.

1. **Model-driven agent.** Implement `AgentAdapter` in `lab/agent-adapters` with a model that chooses among the existing recorded tools. Needs an AI key and a spending limit. Add model prices to `price_catalog`, record tokens as cost records, and count them in the plan and the budgets.
2. **Repeat sessions of that agent.** Its runs vary, so repetitions finally carry information. Check the interval widths in [docs/research/statistics.md](docs/research/statistics.md) against real variance.
3. **Second synthetic application**, for example refunds in a shop. The evaluator's state and checks are about reservations today. Generalize them with two real cases at hand, not before.
4. **Firefox and WebKit in CI**, with a small experiment.
5. **Load test** of the scheduler with simulated workers. The claim lock is the expected limit.
6. **Scheduled experiments and regression alerts.** `GET /intelligence/regressions` already compares consecutive versions.

Mystery shopper, in order:

1. **Understand any site and any agent.** The shopper needs a language model to read free text and to keep a conversation going. Same AI key and spending limit as step 1 above. Money stays judged by card statements.
2. **Recorded permission.** A company's consent, the addresses it covers and an end date. Until then only local addresses are accepted.
3. **Real test cards** from an issuer, with a hard limit. Costs money, so it needs the owner's approval.
4. **Weekly repeats** that show what was fixed and what is new.

Small items:

- Invitations and password reset. Members can only be added in the database today.
- Retention for recordings. Nothing is deleted yet.
- Turn on the dependency graph on GitHub and add `actions/dependency-review-action` to CI.
