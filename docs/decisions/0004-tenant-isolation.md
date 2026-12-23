# 4. Tenant isolation in the database

**Status:** accepted, 2026-12-23

## Context

One forgotten `WHERE org_id = …` would leak one customer's data to another.

## Decision

The API uses two database roles, and neither owns the tables. `ovxa_app` serves requests and is subject to row-level security: it sees nothing until a transaction names an organization, and the code offers no other way to use it. `ovxa_system` is for sign-in, scheduling and workers. The organization always comes from the caller's verified membership. The `x-ovxa-organization` header only selects one of them.

## Alternatives

A database or schema per organization isolates more strongly, but makes migrations and overview queries much harder. Filters in application code alone depend on nobody ever making a mistake.

## Consequences

A missing filter returns nothing instead of someone else's rows. An integration test fails if a new table has no policy. Code that uses the system role is outside this protection and needs careful review.

## Reconsider when

A customer requires physically separate storage.
