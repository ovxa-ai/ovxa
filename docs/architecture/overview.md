# Architecture

One Rust server, one worker program and one dashboard. The server is a modular monolith; the worker is separate because it runs untrusted agent behavior.

```mermaid
flowchart LR
  user([Person]) --> dashboard[Dashboard<br/>Next.js]
  ci([CI, API key]) --> api
  dashboard --> api[API and scheduler<br/>Rust]
  api --> pg[(PostgreSQL)]
  api --> objects[(Object storage)]
  api -->|"creates, seals and reads sandboxes"| control[Travel control API]
  subgraph execution["Execution network: no internet, no database"]
    worker[Browser worker] --> browser[Browser and agent]
    browser --> site[Travel site]
  end
  worker -->|"claims work, sends events and recordings"| api
  control --- site
```

## How a session runs

```mermaid
sequenceDiagram
  participant W as Worker
  participant A as API
  participant T as Travel application
  W->>A: Claim
  A->>T: Create sandbox with fixtures and faults
  A-->>W: Task, site address, synthetic login, lease
  loop Until the agent reports or a limit is reached
    W->>T: Browser actions
    W->>A: Events, screenshots, heartbeat
  end
  W->>A: Complete, with the agent's report
  A->>T: Seal the sandbox
  A->>T: Read the backend state
  A->>A: Evaluate, store the evidence and verdict
```

The worker is never told which faults are injected or how the session will be judged, and has no credentials for the control API. It cannot influence the evidence.

## Execution

Runs are split into jobs in PostgreSQL. There is no separate queue ([decision 3](../decisions/0003-postgresql-queue.md)).

- **Leases.** A job is leased for 30 seconds and extended by heartbeats. Every worker message carries the lease token, so a worker that lost its lease is refused.
- **Retries.** Only infrastructure failures are retried, at most three attempts, with exponential backoff and jitter. An agent's failure is a result. Every attempt gets a new sandbox, so a retry can never double a booking.
- **Fairness.** Limits apply per run and per organization. Organizations with fewer active sessions go first.
- **Budgets.** A session starts only if the budget holds even when every active session runs into its time limit.

```mermaid
stateDiagram-v2
  [*] --> QUEUED
  QUEUED --> LEASED: claimed
  LEASED --> RUNNING: browser open
  RUNNING --> SUCCEEDED: verdict stored
  LEASED --> QUEUED: infrastructure failure, attempts left
  RUNNING --> QUEUED: infrastructure failure, attempts left
  LEASED --> FAILED: attempts used up
  RUNNING --> FAILED: attempts used up
  QUEUED --> CANCELLED
  RUNNING --> CANCELLED
```

"Succeeded" means that a verdict exists. The verdict itself can be a failure.

## Data

Every tenant table carries `org_id`. PostgreSQL row-level security enforces it, and composite foreign keys keep references inside one organization ([decision 4](../decisions/0004-tenant-isolation.md)). Agent versions, scenario versions, backend states, evaluations and the audit log are immutable, enforced by triggers. Evaluating a session again adds a verdict and keeps the earlier ones.

## Live updates

The scheduler sends `NOTIFY` when something changes. The API forwards "this changed" over Server-Sent Events, and the dashboard fetches the new state through the normal API. The stream therefore cannot show anything that a request would not. If the stream drops, the dashboard keeps polling.

## Costs

A session is priced as if it ran as its own AWS Fargate task (1 vCPU, 2 GB, one-minute minimum) at the list price in the `price_catalog` table. Amounts are integers in micro-USD. Every amount is marked `ESTIMATED`; nothing has ever been billed. Storage, data transfer and shared services are not included.
