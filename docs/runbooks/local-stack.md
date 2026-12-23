# Runbook: local stack

Start with `make doctor`. It checks tools, configuration, ports, database, storage and services, and prints a fix for each problem.

| Symptom                                 | Likely cause                                                   | What to do                                                                      |
| --------------------------------------- | -------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `make dev` stops at `seed` or `migrate` | The passwords in `.env` changed after the database was created | Restore the old `.env`, or `make reset-local` to start with an empty database   |
| "Port … is taken by another program"    | Another server uses it                                         | Change the port in `.env`, then `make dev`                                      |
| Sessions stay queued                    | No worker, or none with the chosen browser                     | `make logs SERVICE=worker`; check `OVXA_WORKER_BROWSERS` in `.env`              |
| Sessions end as infrastructure errors   | Too little memory, or the travel site is down                  | `make logs SERVICE=travel`; lower `OVXA_WORKER_CAPACITY`                        |
| A run stops as "partially completed"    | A budget was reached                                           | The run page names the budget. Raise it under Costs, or approve the next launch |
| "Reconnecting" in the header            | The event stream dropped                                       | It reconnects by itself, and pages keep refreshing                              |
| A recording does not play               | Its link is older than 30 minutes                              | Reload the page                                                                 |

## Look into the database

```sh
docker compose exec postgres psql -U postgres ovxa
```

```sql
-- What is waiting or running, and why something was retried
SELECT state, attempts, worker_id, lease_expires_at, last_error FROM execution_jobs
WHERE state NOT IN ('SUCCEEDED', 'CANCELLED') ORDER BY id;
```

## A worker disappears

Nothing to do. Its leases expire after 30 seconds, and the sessions are repeated in new sandboxes, up to three attempts. The lost attempts stay visible as infrastructure errors.

## Backup

The local data lives in the Docker volumes `ovxa_postgres` and `ovxa_objects`. There is no backup. Treat it as disposable.
