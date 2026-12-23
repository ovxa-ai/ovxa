# 3. PostgreSQL as the job queue

**Status:** accepted, 2026-12-23

## Context

Sessions take seconds to minutes, need limits per run and per organization, and must never be lost or judged twice. Job state, verdicts and costs have to change together.

## Decision

Jobs are rows. A claim takes an advisory lock, picks the next job that fits all limits, and writes a lease with a random token. A background task recovers expired leases every five seconds.

## Alternatives

NATS JetStream or SQS deliver messages well, but limits, budgets and fairness would still need the database, and the queue and the database could disagree. Temporal solves durability, at the price of a second system to operate.

## Consequences

There is one system to run and one transaction per change. Claims are serialized, which is fine for long jobs but limits the claim rate. That limit has not been measured.

## Reconsider when

Claims take a noticeable share of session time, or thousands of sessions have to start per minute.
