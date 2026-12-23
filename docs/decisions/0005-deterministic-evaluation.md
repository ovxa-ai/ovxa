# 5. Verdicts come from the backend, by fixed rules

**Status:** accepted, 2026-12-23

## Context

The question is whether the business outcome happened. Agents report success when it did not, and a model that judges a transcript can be convinced by the same words.

## Decision

The control plane seals the sandbox, reads the application's state with credentials the agent never had, and applies the scenario's assertions in code. The report is recorded and compared with the state, and is never used as proof. Without a state the verdict is `INCONCLUSIVE`. Each verdict stores the evaluator version and a hash of the evidence.

## Alternatives

A model as the judge handles open questions, but its verdict is not reproducible and can be manipulated by page content. Screenshots alone show what the page claims, not what was stored.

## Consequences

The same evidence always gives the same verdict, and old sessions can be evaluated again with new rules. Applications have to offer a control API, so only applications built or adapted for the lab can be used.

## Reconsider when

Scenarios need judgments that no backend state can answer. A model may then add findings, but must not overrule the state.
