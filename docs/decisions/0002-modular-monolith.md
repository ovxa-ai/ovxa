# 2. Modular monolith with three crates

**Status:** accepted, 2026-12-23

## Context

The specification lists many modules: identity, projects, scheduling, evaluation, cost and others. Splitting them into services or crates early costs coordination and gives nothing yet.

## Decision

One server program, built from three crates that differ in what they may do. `ovxa-core` has no I/O and holds every rule. `ovxa-storage` owns connections and isolation. `ovxa-api` holds HTTP and scheduling. The browser worker is a separate TypeScript program, because it runs agent behavior and because Playwright's main API is there.

## Alternatives

A crate per domain module was rejected: most would hold one file and share the same tables. Separate services were rejected: they would need distributed transactions between a session, its verdict and its cost.

## Consequences

The evaluator, cost and statistics rules are tested without a database. Domain boundaries inside `ovxa-api` rest on modules and review, not on the compiler.

## Reconsider when

One part needs its own scaling or release schedule, or a module of `ovxa-api` is needed by a second program.
