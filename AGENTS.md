# Working in this repository

Read [docs/architecture/overview.md](docs/architecture/overview.md) first. [NEXT_STEPS.md](NEXT_STEPS.md) says what comes next.

## Rules that must hold

- A verdict comes from backend state, never from the agent's report or a model's opinion. Without state it is `INCONCLUSIVE`. The mystery shopper has no backend access and uses its own card statements instead ([decision 8](docs/decisions/0008-outside-evidence.md)).
- The worker never receives faults, assertions or control API credentials.
- Request handlers reach tenant data only through `Database::tenant`. New tenant tables need `org_id`, row-level security and a composite foreign key. An integration test checks for the policy.
- Never edit a migration that is on `main`. Add a new one.
- Money is integers. Estimated amounts are labelled as estimated.
- Only synthetic applications. No real purchases, credentials or third-party sites.
- Say what was verified and what was not. Do not claim support for an agent, browser or cloud that has not run here.
- No paid resources, deployments or external accounts without the owner's explicit approval.

## Commands

```sh
make check             # lint, types, unit tests, API contract
make test-integration  # starts and removes its own PostgreSQL
make dev && make test-e2e
```

After changing an API route or type, run `make api-client` and commit the result. After changing evaluation rules, raise `EVALUATOR_VERSION`.

## Style

- Rules without I/O belong in `ovxa-core`, with unit tests.
- Comments explain why. No placeholders, and no controls in the dashboard that do nothing.
- The dashboard uses the tokens in `globals.css`, light and dark, and passes axe at WCAG 2.2 AA. Queries that follow live changes have a key starting with `"live"`.
- The version of `playwright` in `lab/browser-runner/package.json` and the image tag in `node.Dockerfile` change together.

## When you finish

Update [PROGRESS.md](PROGRESS.md), [NEXT_STEPS.md](NEXT_STEPS.md) and [CHANGELOG.md](CHANGELOG.md). Record decisions that are hard to reverse in [docs/decisions](docs/decisions/README.md).
