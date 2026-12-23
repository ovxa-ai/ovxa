import { randomBytes } from "node:crypto";
import { hostname } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { ControlPlane } from "./control-plane.ts";
import { runSession, type BrowserName } from "./run-session.ts";

const VERSION = "0.1.0";
const POLL_MS = 1_000;
const MAX_BACKOFF_MS = 15_000;

function setting(name: string, fallback?: string): string {
  const value = process.env[name] || fallback;
  if (value === undefined) {
    console.error(`${name} is not set. Copy .env.example to .env or run \`make setup\`.`);
    process.exit(1);
  }
  return value;
}

const browsers = setting("OVXA_WORKER_BROWSERS", "chromium").split(",") as BrowserName[];
const capacity = Number(setting("OVXA_WORKER_CAPACITY", "2"));
const executablePath = process.env["OVXA_CHROMIUM_PATH"] || undefined;
const workerId = `${hostname()}-${randomBytes(3).toString("hex")}`;
const controlPlane = new ControlPlane(setting("OVXA_API_URL"), setting("OVXA_WORKER_TOKEN"));

const log = (level: "info" | "error", message: string, fields: Record<string, unknown> = {}): void =>
  console.log(JSON.stringify({ time: new Date().toISOString(), level, message, worker: workerId, ...fields }));

const shutdown = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    log("info", "stopping; active sessions go back to the queue");
    shutdown.abort();
  });
}

/** One slot: executes sessions one after the other until the worker stops. */
async function slot(): Promise<void> {
  let backoff = POLL_MS;
  while (!shutdown.signal.aborted) {
    let idle = true;
    try {
      const assignment = await controlPlane.claim({ worker_id: workerId, browsers, capacity, version: VERSION });
      if (assignment) {
        idle = false;
        const fields = { session: assignment.session_id, browser: assignment.browser };
        log("info", "session started", fields);
        const result = await runSession(assignment, controlPlane.session(assignment), {
          shutdown: shutdown.signal,
          ...(executablePath && { executablePath }),
        });
        log("info", "session ended", { ...fields, result });
      }
      backoff = POLL_MS;
    } catch (error) {
      log("error", "worker request failed", { error: String(error), retry_ms: backoff });
      backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
      idle = true;
    }
    if (idle) await sleep(backoff, undefined, { signal: shutdown.signal }).catch(() => undefined);
  }
}

log("info", "worker started", { browsers, capacity, version: VERSION });
await Promise.all(Array.from({ length: capacity }, slot));
