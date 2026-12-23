import type { Schemas } from "@ovxa/api-client";
import type { Session } from "./control-plane.ts";

type NewEvent = Schemas["NewEvent"];
export type EventKind =
  | "lifecycle"
  | "navigation"
  | "action"
  | "decision"
  | "report"
  | "console"
  | "blocked"
  | "error";

const FLUSH_MS = 500;
const MAX_TEXT = 500;
/** A page that logs in a loop must not fill the session's event budget. */
const MAX_NOISE_EVENTS = 200;
const NOISE: ReadonlySet<EventKind> = new Set(["console", "blocked", "navigation"]);

/**
 * Orders events on one monotonic clock and sends them in batches. Values
 * registered as secret are removed from everything that is recorded.
 */
export class Recorder {
  readonly #session: Session;
  readonly #start = performance.now();
  readonly #secrets: string[] = [];
  #pending: NewEvent[] = [];
  #seq = 0;
  #noise = 0;
  #steps = 0;
  #currentStep: string | undefined;
  #timer: NodeJS.Timeout | undefined;
  #sending: Promise<void> = Promise.resolve();
  /** First delivery failure. The session cannot be trusted after one. */
  failure: unknown;

  constructor(session: Session) {
    this.#session = session;
  }

  elapsed(): number {
    return Math.max(0, Math.round(performance.now() - this.#start));
  }

  redact(secret: string): void {
    if (secret) this.#secrets.push(secret);
  }

  clean(text: string): string {
    const redacted = this.#secrets.reduce((t, s) => t.replaceAll(s, "[redacted]"), text);
    return redacted.length > MAX_TEXT ? `${redacted.slice(0, MAX_TEXT)}…` : redacted;
  }

  record(kind: EventKind, name: string, detail: Record<string, unknown> = {}, at = this.elapsed()): number {
    if (NOISE.has(kind) && ++this.#noise > MAX_NOISE_EVENTS) return -1;
    const seq = this.#seq++;
    if (kind === "action") {
      this.#steps++;
      this.#currentStep = name;
    }
    const cleaned = JSON.parse(JSON.stringify(detail), (_, v: unknown) =>
      typeof v === "string" ? this.clean(v) : v,
    ) as Record<string, never>;
    this.#pending.push({ seq, t_ms: at, kind, name, detail: cleaned });
    this.#timer ??= setTimeout(() => void this.flush(), FLUSH_MS);
    return seq;
  }

  get steps(): number {
    return this.#steps;
  }

  /** Sends everything recorded so far. Batches go out one at a time, in order. */
  flush(): Promise<void> {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#sending = this.#sending.then(async () => {
      if (this.#pending.length === 0 || this.failure) return;
      const events = this.#pending;
      this.#pending = [];
      try {
        await this.#session.events({ events, steps: this.#steps, current_step: this.#currentStep });
      } catch (error) {
        this.failure = error;
      }
    });
    return this.#sending;
  }
}
