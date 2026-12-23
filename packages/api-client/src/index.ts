import createClient, { type ClientOptions } from "openapi-fetch";
import type { components, paths } from "./schema.ts";

export type Schemas = components["schemas"];
export type { paths };

/** Error returned by the API, with its stable code. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: unknown;

  constructor(status: number, body: unknown) {
    const error = (body ?? {}) as { code?: unknown; message?: unknown; details?: unknown };
    super(typeof error.message === "string" ? error.message : `The server answered with status ${status}.`);
    this.name = "ApiError";
    this.status = status;
    this.code = typeof error.code === "string" ? error.code : "UNKNOWN";
    this.details = error.details;
  }
}

export const createApiClient = (options: ClientOptions) => createClient<paths>(options);

/** Returns the data of a response or throws an `ApiError`. */
export async function unwrap<T>(
  request: Promise<{ data?: T; error?: unknown; response: Response }>,
): Promise<T> {
  const { data, error, response } = await request;
  if (!response.ok) throw new ApiError(response.status, error);
  return data as T;
}
