import { ApiError, createApiClient, unwrap, type Schemas } from "@ovxa/api-client";
import { setTimeout as sleep } from "node:timers/promises";

export type Assignment = Schemas["Assignment"];

const REQUEST_TIMEOUT_MS = 30_000;
const RETRY_DELAYS_MS = [200, 1_000, 3_000];

/** Retries transport failures and 5xx answers. All session messages are idempotent. */
async function retrying<T>(request: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await request();
    } catch (error) {
      const delay = RETRY_DELAYS_MS[attempt];
      const permanent = error instanceof ApiError && error.status < 500 && error.status !== 429;
      if (permanent || delay === undefined) throw error;
      await sleep(delay * (0.5 + Math.random() / 2));
    }
  }
}

export class ControlPlane {
  readonly #client: ReturnType<typeof createApiClient>;

  constructor(baseUrl: string, workerToken: string) {
    this.#client = createApiClient({
      baseUrl,
      headers: { authorization: `Bearer ${workerToken}` },
      fetch: (request: Request) =>
        fetch(request, { signal: AbortSignal.any([request.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]) }),
    });
  }

  /** Not retried here: a claim whose answer got lost expires and is requeued. */
  async claim(body: Schemas["ClaimRequest"]): Promise<Assignment | undefined> {
    return (await unwrap(this.#client.POST("/internal/worker/v1/claim", { body }))) as Assignment | undefined;
  }

  session(assignment: Assignment): Session {
    return new Session(this.#client, assignment);
  }
}

/** Messages about one claimed session, authenticated by its lease. */
export class Session {
  readonly #client: ReturnType<typeof createApiClient>;
  readonly #params: { path: { id: string }; header: { "x-lease-token": string } };

  constructor(client: ReturnType<typeof createApiClient>, assignment: Assignment) {
    this.#client = client;
    this.#params = {
      path: { id: assignment.session_id },
      header: { "x-lease-token": assignment.lease_token },
    };
  }

  started(body: Schemas["Started"]): Promise<unknown> {
    const params = this.#params;
    return retrying(() => unwrap(this.#client.POST("/internal/worker/v1/sessions/{id}/started", { params, body })));
  }

  heartbeat(): Promise<unknown> {
    const params = this.#params;
    return unwrap(this.#client.POST("/internal/worker/v1/sessions/{id}/heartbeat", { params }));
  }

  events(body: Schemas["EventBatch"]): Promise<unknown> {
    const params = this.#params;
    return retrying(() => unwrap(this.#client.POST("/internal/worker/v1/sessions/{id}/events", { params, body })));
  }

  upload(name: string, content: Buffer, info: { event_seq?: number; t_ms?: number } = {}): Promise<unknown> {
    const { path, header } = this.#params;
    return retrying(() =>
      unwrap(
        this.#client.PUT("/internal/worker/v1/sessions/{id}/artifacts/{name}", {
          params: { path: { ...path, name }, header, query: info },
          headers: { "content-type": "application/octet-stream" },
          body: content as unknown as number[],
          bodySerializer: (body) => body as unknown as BodyInit,
        }),
      ),
    );
  }

  complete(body: Schemas["CompleteRequest"]): Promise<unknown> {
    const params = this.#params;
    return retrying(() => unwrap(this.#client.POST("/internal/worker/v1/sessions/{id}/complete", { params, body })));
  }
}

export const isLeaseLost = (error: unknown): boolean => error instanceof ApiError && error.code === "LEASE_LOST";
