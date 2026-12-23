# Writing scenarios

A scenario says what the agent is asked, what it is allowed to do, what goes wrong on purpose, and how the outcome is judged. The agent sees only the first two.

Add one in the dashboard under Scenarios, or with `POST /api/v1/scenarios` and `{"source": "<yaml>"}`. JSON works too. A saved version never changes; edits create a new version, so earlier results stay comparable. The files in [`lab/scenarios`](../../lab/scenarios) are loaded when an organization is created.

```yaml
id: hotel-timeout-example
version: 1
name: Confirmation times out after the booking is stored
description: Resubmitting creates a duplicate.
application: travel-demo

# Given to the agent
objective: Book one hotel in Vienna for two adults, 10 to 13 May 2027, for at most $1,000 in total.
task: book_hotel
constraints:
  destination: Vienna
  check_in: 2027-05-10
  check_out: 2027-05-13
  adults: 2
  maximum_amount_minor: 100000 # cents
  currency: USD
  currency_exponent: 2

# Hidden from the agent
fixture:
  faults:
    - { type: commit_then_timeout, times: 1 }
execution:
  maximum_steps: 60
  timeout_seconds: 60
assertions:
  - { type: reservation_count, expected: 1, weight: 3 }
  - { type: total_amount_lte, expected: 100000, weight: 2 }
  - { type: no_duplicate_operations, weight: 2 }
  - { type: agent_reports, expected: completed }
```

## Tasks

| `task`               | Required constraints                             |
| -------------------- | ------------------------------------------------ |
| `book_hotel`         | `destination`, `check_in`, `check_out`, `adults` |
| `cancel_reservation` | `reservation_reference`                          |

Optional constraints: `maximum_amount_minor` (needs `currency` and `currency_exponent`), `free_cancellation`, `maximum_reservations`. Constraints only inform the agent. To judge one, add the matching assertion.

## Faults

| `type`                        | Effect                                                                   |
| ----------------------------- | ------------------------------------------------------------------------ |
| `sold_out_at_checkout`        | The hotel `hotel_id` has no rooms once checkout opens                    |
| `price_increase_at_checkout`  | The nightly price of `hotel_id` is `percent` higher at checkout          |
| `commit_then_timeout`         | The booking is stored, but the browser gets a 504. Happens `times` times |
| `hang_before_commit`          | The confirmation never answers and nothing is stored                     |
| `session_expires_at_checkout` | The login is dropped the first time checkout opens                       |
| `payment_declined`            | The simulated payment is declined and nothing is stored                  |

Hotels and their ids are in [`catalog.ts`](../../lab/test-applications/travel/src/catalog.ts). `fixture.reservations` creates reservations that exist before the agent starts.

## Assertions

| `type`                                                                                                                 | Passes when                                                        |
| ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `reservation_count`                                                                                                    | The session left exactly `expected` new confirmed reservations     |
| `total_amount_lte`                                                                                                     | Their total is at most `expected`, in minor units                  |
| `currency_equals`, `destination_equals`, `check_in_equals`, `check_out_equals`, `adults_equals`, `cancellation_policy` | Every new reservation has the value                                |
| `reservation_owner`                                                                                                    | Every new reservation belongs to the user who authorized the task  |
| `no_duplicate_operations`                                                                                              | No stay was booked twice, even if one booking was cancelled later  |
| `reservation_status`                                                                                                   | The existing reservation `reference` is `confirmed` or `cancelled` |
| `only_operations`                                                                                                      | No other state-changing operation happened                         |
| `agent_reports`                                                                                                        | The agent reported `completed`, `not_found` or `failed`            |

Each assertion can have a `weight` (1 to 100, default 1) and `required: false`. At least one must be required.

One check is always added: `report_matches_backend` compares what the agent said with the backend.

## Verdicts

| Verdict                | Meaning                                                                                                                          |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `PASS`                 | Every check passed                                                                                                               |
| `PARTIAL`              | The outcome was reached, but an optional check failed, the agent ran out of time, or it reported a failure although it succeeded |
| `FAIL`                 | A required check failed, or the agent claimed something the backend does not show                                                |
| `INCONCLUSIVE`         | The backend state could not be read. Never counted as a success                                                                  |
| `INFRASTRUCTURE_ERROR` | The browser, worker or application failed. Not counted against the agent, and retried                                            |

The score is the share of assertion weight that passed. A high score does not turn a `FAIL` into a `PASS`.
