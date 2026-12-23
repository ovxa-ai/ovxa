# OVXA Agent Lab

Runs AI agents through business tasks in a real browser, then checks what actually happened in the backend.

An agent that says "Booked" may have booked twice, paid over the limit, or booked nothing. OVXA does not take its word for it. It gives the agent a synthetic application, records everything the agent does, reads the application's backend itself, and compares.

![A session in which the agent reported success, but the backend holds two reservations](docs/images/session.png)

> **Status: early.** The lab runs on your own machine with three deterministic reference agents. No commercial agent or AI model is integrated yet, and there is no hosted version. [PROGRESS.md](PROGRESS.md) lists what is verified and what is only planned.

## Start

You need Docker with Compose 2.24 or newer, and 4 GB of memory for containers. No cloud account and no AI key.

```sh
make setup   # creates .env with random secrets
make dev     # builds and starts everything
make demo    # 36 real browser sessions, about 2 minutes
```

Open <http://localhost:3000> and sign in as `demo@ovxa.local`. The password is `OVXA_DEMO_PASSWORD` in `.env`. `viewer@ovxa.local` has the same password and can only read.

If something does not work, run `make doctor`. It names the problem and the fix.

## What you can do

- Combine agent versions, scenarios, browsers and repetitions into an experiment, and see its duration and cost before you start it.
- Watch the browsers live, and pause, resume or cancel a run.
- Replay any session: video in step with every action, what the agent said next to what the backend shows, and each check with its evidence.
- Compare two runs or two agent versions, with confidence intervals that say when there is too little data.
- Write your own [scenarios](docs/product/scenario-authoring.md) in YAML.

The twelve included scenarios cover budgets, cancellation policies, sold-out rooms, price changes, expired logins, declined payments, and confirmations that time out before or after the booking was stored.

## Commands

| Command                                                | What it does                                              |
| ------------------------------------------------------ | --------------------------------------------------------- |
| `make dev`, `make stop`, `make restart`                | Start, stop and restart the local stack                   |
| `make demo`                                            | Run every reference agent on every scenario               |
| `make doctor`, `make logs`                             | Diagnose, and follow logs (`SERVICE=api` for one service) |
| `make migrate`, `make seed`                            | Apply migrations, create the demo users                   |
| `make reset-local`                                     | Delete all local data and start again                     |
| `make test`, `make test-integration`, `make test-e2e`  | Unit, database and browser tests                          |
| `make lint`, `make format`, `make check`, `make build` | Code quality and images                                   |

Tests and linting also need Node.js 22.12, pnpm 10 and Rust 1.97.

## Repository

| Path                                       | Contents                                                                                                                                                   |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `crates/ovxa-core`                         | Rules without I/O: scenarios, evaluation, costs, statistics, states                                                                                        |
| `crates/ovxa-storage`                      | Database access, tenant isolation, object storage                                                                                                          |
| `crates/ovxa-api`, `apps/api`              | HTTP API, scheduler, worker protocol, and the `ovxa` program                                                                                               |
| `apps/dashboard`                           | Next.js dashboard                                                                                                                                          |
| `lab/browser-runner`, `lab/agent-adapters` | Browser worker and the agents it can run                                                                                                                   |
| `lab/scenarios`, `lab/test-applications`   | Scenario definitions and the synthetic travel site                                                                                                         |
| `packages/api-client`                      | OpenAPI document and the TypeScript client generated from it                                                                                               |
| `docs`                                     | [Architecture](docs/architecture/overview.md), [decisions](docs/decisions/README.md), [security](docs/security/threat-model.md), [API](docs/api/README.md) |

## License

[Apache 2.0](LICENSE)
