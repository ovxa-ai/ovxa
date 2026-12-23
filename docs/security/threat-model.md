# Threat model

Scope: the local Agent Lab as it is in this repository. There has been no external security review, and OVXA claims no certification.

## What is protected

Evidence and verdicts, tenant data, and the machine that runs the browsers.

## Threats and controls

| Threat                                             | Control                                                                                                                                                                                 | Tested by                              |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------- |
| One tenant reads or changes another's data         | Row-level security for a role that does not own the tables, composite foreign keys, organization taken from verified membership                                                         | Integration tests                      |
| An agent fakes its result                          | The control plane reads the backend itself, with credentials that neither agent nor worker has, after sealing the sandbox                                                               | Integration tests                      |
| An agent learns how it is judged                   | Faults and assertions are never sent to the worker                                                                                                                                      | Integration test                       |
| History is rewritten                               | Immutable versions, evidence, verdicts and audit log; triggers and missing privileges                                                                                                   | Integration test                       |
| A page attacks the network from inside the browser | Browser may contact one origin only: request interception, WebSocket blocking, and host resolution limits in Chromium. In Compose, the worker's network has no internet and no database | Unit tests; checked by hand in Compose |
| A lost worker writes late                          | Lease tokens, checked on every message                                                                                                                                                  | Integration test                       |
| Stolen session cookie or forged request            | HTTP-only, same-site strict, `Secure` outside local development, 12 hours, stored as a hash                                                                                             | Integration test for the attributes    |
| Password guessing                                  | Argon2id, 10 attempts per minute per email, equal work for unknown emails                                                                                                               | Integration test for the limit         |
| Leaked API key                                     | Stored as a hash, bound to one organization, expires, can be revoked, cannot administer                                                                                                 | Integration test                       |
| Leaked recording link                              | HMAC signature, 30 minutes                                                                                                                                                              | Integration test                       |
| Credentials in recordings                          | Password values are removed from events and masked in screenshots                                                                                                                       | Unit test for events                   |
| Runaway cost                                       | Hard budgets at worst-case cost, concurrency limits, approval recorded in the audit log                                                                                                 | Integration test                       |
| Spreadsheet formulas in CSV exports                | Fields are quoted and made inert                                                                                                                                                        | Unit test                              |

Only standard cryptography is used: Argon2id, SHA-256, HMAC-SHA-256 and the operating system's random generator.

## Known limits

- **Browser sandbox.** Playwright starts Chromium without its own sandbox. The container is the boundary: no root, no capabilities, no internet. Agents are part of this repository. Before running agents or sites written by others, each session needs its own isolated machine.
- **Playwright traces** contain the synthetic password of the session. It works only in that session's sandbox, which is sealed at the end. Real credentials must never be used in a scenario.
- **Control API.** In Compose, workers can reach the port of the travel control API. A 192-bit token protects it.
- **System role.** Sign-in, scheduling and worker code is not restricted to one tenant by the database.
- **Rate limits** are kept in memory, per server process.
- **No** single sign-on, multi-factor authentication, password reset, invitations, retention rules or encryption keys per tenant.
- **Local HTTP.** The local stack uses plain HTTP on 127.0.0.1.

## Reporting a problem

Use a private [security advisory](https://github.com/ovxa-ai/ovxa/security/advisories/new) on GitHub, not a public issue.
