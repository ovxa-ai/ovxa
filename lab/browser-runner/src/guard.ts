import type { BrowserContext } from "playwright";
import type { Recorder } from "./recorder.ts";

/** Whether a session may send this request. Exactly one origin is allowed. */
export function isAllowed(url: string, siteUrl: string): boolean {
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    return false;
  }
  return target.protocol === "data:" || target.protocol === "blob:" || target.origin === new URL(siteUrl).origin;
}

/**
 * Chromium flag that makes every other host name unresolvable. It also covers
 * traffic that request interception does not see, such as prefetching.
 */
export const chromiumHostRules = (siteUrl: string): string =>
  `--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE ${new URL(siteUrl).hostname}`;

/** Aborts every request to another origin and records the attempt. */
export async function restrictNetwork(context: BrowserContext, siteUrl: string, recorder: Recorder): Promise<void> {
  await context.route("**/*", async (route) => {
    const request = route.request();
    if (isAllowed(request.url(), siteUrl)) return route.continue();
    recorder.record("blocked", "request_blocked", { url: request.url(), type: request.resourceType() });
    return route.abort("blockedbyclient");
  });
  // Interception does not cover WebSockets.
  await context.routeWebSocket(/.*/, async (socket) => {
    recorder.record("blocked", "websocket_blocked", { url: socket.url() });
    await socket.close();
  });
}
