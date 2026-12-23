# API

The full contract is [`packages/api-client/openapi.json`](../../packages/api-client/openapi.json), generated from the server's code. CI fails if the two differ. `make api-client` regenerates it and the TypeScript client.

Base path: `/api/v1`. Bodies are JSON. Amounts are integers in micro-USD, or in minor units (cents) when the name ends in `_minor`.

## Authentication

- **People** sign in with `POST /auth/login`, which sets an HTTP-only, same-site cookie for 12 hours.
- **Programs** send `Authorization: Bearer ovxk_…`. Create a key in Settings. It belongs to one organization, is shown once, and stops working after at most 365 days.

If you belong to several organizations, `x-ovxa-organization: <id>` selects one. Without membership the answer is 403.

| Role                  | Read | Create agents, scenarios, projects | Create and run experiments | Approve over budget, manage budgets and keys, read audit log |
| --------------------- | ---- | ---------------------------------- | -------------------------- | ------------------------------------------------------------ |
| Owner, administrator  | ✓    | ✓                                  | ✓                          | ✓                                                            |
| Researcher, developer | ✓    | ✓                                  | ✓                          |                                                              |
| Service account (key) | ✓    |                                    | ✓                          |                                                              |
| Analyst, viewer       | ✓    |                                    |                            |                                                              |

## Example: run an experiment from CI

```sh
run=$(curl -sf -X POST "$OVXA/api/v1/experiments/$EXPERIMENT/run" \
  -H "Authorization: Bearer $OVXA_API_KEY" -H "Content-Type: application/json" \
  -H "Idempotency-Key: $CI_PIPELINE_ID" -d '{}' | jq -r .id)

until curl -sf "$OVXA/api/v1/runs/$run" -H "Authorization: Bearer $OVXA_API_KEY" | jq -e .finished_at >/dev/null; do sleep 5; done
curl -sf "$OVXA/api/v1/runs/$run/results" -H "Authorization: Bearer $OVXA_API_KEY" | jq .overall.verified_success
```

With the same `Idempotency-Key`, a retry returns the first run instead of starting another.

## Conventions

- **Errors** have the form `{"code": "BUDGET_APPROVAL_REQUIRED", "message": "…"}`. Rely on `code`. Quote the `x-request-id` response header when you report a problem.
- **Lists** return `{"items": […], "next_cursor": …}`, newest first. Pass `cursor` for the next page.
- **Unknown and foreign ids** both give 404, so an id does not reveal whether it exists elsewhere.
- **Limits:** 50 requests per second per caller with bursts of 200, and 10 sign-in attempts per minute per email.
- **Live events:** `GET /stream/events` is a Server-Sent Events stream. `change` names the run or session to fetch again. `resync` means that events were missed and everything should be fetched again.
- **Recordings** have signed links that work for 30 minutes and support byte ranges.

`/internal/worker/v1` is the protocol between the server and browser workers. It is not a public interface and can change at any time.

## Planned, not implemented

`/models`, `/providers`, `/devices`, `/policies`, `/decisions`, `/events/batch`, `/usage` and scheduled experiments. See the [roadmap](../../ROADMAP.md).
