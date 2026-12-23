import { createApiClient, unwrap, ApiError, type Schemas } from "@ovxa/api-client";

export type { Schemas };
export { ApiError, unwrap };

const ORGANIZATION_KEY = "ovxa.organization";

export const storedOrganization = (): string | null =>
  typeof window === "undefined" ? null : window.localStorage.getItem(ORGANIZATION_KEY);

export const storeOrganization = (id: string): void => window.localStorage.setItem(ORGANIZATION_KEY, id);
export const forgetOrganization = (): void => window.localStorage.removeItem(ORGANIZATION_KEY);

/** Same origin; the server forwards /api to the control plane. */
export const api = createApiClient({
  baseUrl: typeof window === "undefined" ? "http://dashboard" : window.location.origin,
});

api.use({
  onRequest({ request }) {
    const organization = storedOrganization();
    if (organization) request.headers.set("x-ovxa-organization", organization);
    return request;
  },
});

export const errorMessage = (error: unknown): string =>
  error instanceof ApiError ? error.message : "The server could not be reached. Check that the API is running.";
