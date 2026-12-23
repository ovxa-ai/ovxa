import type { BrowserTools, ClickResult } from "@ovxa/agent-adapters";
import type { Frame, Locator, Page, Response } from "playwright";
import { setTimeout as sleep } from "node:timers/promises";
import type { Session } from "./control-plane.ts";
import type { Recorder } from "./recorder.ts";

export class StepLimitError extends Error {
  constructor(limit: number) {
    super(`The agent reached the limit of ${limit} steps.`);
  }
}

/** Finding an element takes at most this long; a missing element is the agent's failure. */
const ELEMENT_TIMEOUT_MS = 10_000;

export class RecordingTools implements BrowserTools {
  readonly page: Page;
  readonly signal: AbortSignal;
  readonly #session: Session;
  readonly #recorder: Recorder;
  readonly #siteUrl: string;
  readonly #maximumSteps: number;
  readonly #paceMs: number;
  #uploads: Promise<void> = Promise.resolve();
  uploadFailure: unknown;

  constructor(options: {
    page: Page;
    signal: AbortSignal;
    session: Session;
    recorder: Recorder;
    siteUrl: string;
    maximumSteps: number;
    paceMs: number;
  }) {
    this.page = options.page;
    this.signal = options.signal;
    this.#session = options.session;
    this.#recorder = options.recorder;
    this.#siteUrl = options.siteUrl;
    this.#maximumSteps = options.maximumSteps;
    this.#paceMs = options.paceMs;
  }

  async goto(name: string, path: string): Promise<Response | null> {
    const url = new URL(path, this.#siteUrl);
    return this.#act(name, { type: "goto", path: url.pathname + url.search }, undefined, () =>
      this.page.goto(url.href, { waitUntil: "load" }),
    );
  }

  async click(name: string, target: Locator, options: { timeoutMs?: number | null } = {}): Promise<ClickResult> {
    return this.#act(name, { type: "click" }, target, async () => {
      // Without a limit the wait ends when the session is stopped from outside.
      const timeout = options.timeoutMs === undefined ? 30_000 : (options.timeoutMs ?? 0);
      const isMainFrame = (frame: Frame): boolean => frame === this.page.mainFrame();
      // The response carries the status; the commit means that the page the
      // agent reads next is the new one.
      const navigation = Promise.all([
        this.page.waitForResponse(
          (r) => r.request().isNavigationRequest() && isMainFrame(r.frame()) && !isRedirect(r),
          { timeout },
        ),
        this.page.waitForEvent("framenavigated", { predicate: isMainFrame, timeout }),
      ]).then(
        ([response]): ClickResult => ({ kind: "loaded", status: response.status() }),
        (error: unknown): ClickResult => {
          if (isTimeout(error)) return { kind: "no_answer" };
          throw error;
        },
      );
      // `noWaitAfter` keeps the click from waiting for a response that may never come.
      const [result] = await Promise.all([
        navigation,
        // eslint-disable-next-line @typescript-eslint/no-deprecated -- its replacement is not the default yet
        target.click({ timeout: ELEMENT_TIMEOUT_MS, noWaitAfter: true }),
      ]);
      if (result.kind === "loaded") await this.page.waitForLoadState("load");
      return result;
    });
  }

  fill(name: string, target: Locator, value: string, options: { sensitive?: boolean } = {}): Promise<void> {
    if (options.sensitive) this.#recorder.redact(value);
    return this.#act(name, { type: "fill", value }, target, () => target.fill(value, { timeout: ELEMENT_TIMEOUT_MS }));
  }

  async select(name: string, target: Locator, value: string): Promise<void> {
    await this.#act(name, { type: "select", value }, target, () =>
      target.selectOption({ label: value }, { timeout: ELEMENT_TIMEOUT_MS }),
    );
  }

  check(name: string, target: Locator): Promise<void> {
    return this.#act(name, { type: "check" }, target, () => target.check({ timeout: ELEMENT_TIMEOUT_MS }));
  }

  decide(name: string, reason: string, detail: Record<string, unknown> = {}): void {
    this.#recorder.record("decision", name, { reason, ...detail });
  }

  async #act<T>(
    name: string,
    detail: Record<string, unknown>,
    target: Locator | undefined,
    perform: () => Promise<T>,
  ): Promise<T> {
    this.signal.throwIfAborted();
    if (this.#recorder.steps >= this.#maximumSteps) throw new StepLimitError(this.#maximumSteps);
    await sleep(this.#paceMs, undefined, { signal: this.signal });
    const box = target ? await target.boundingBox({ timeout: ELEMENT_TIMEOUT_MS }) : null;
    const startedAt = this.#recorder.elapsed();
    let error: unknown;
    try {
      return await perform();
    } catch (e) {
      error = e;
      throw e;
    } finally {
      // Recorded at its start time, but written once its result is known.
      const seq = this.#recorder.record(
        "action",
        name,
        {
          ...detail,
          ...(box && { box }),
          duration_ms: this.#recorder.elapsed() - startedAt,
          ...(error !== undefined && { error: firstLine(error) }),
        },
        startedAt,
      );
      await this.#screenshot(seq);
    }
  }

  async #screenshot(seq: number): Promise<void> {
    let image: Buffer;
    try {
      // The mask hides typed passwords, which some browsers briefly show.
      image = await this.page.screenshot({
        type: "jpeg",
        quality: 70,
        timeout: 5_000,
        maskColor: "#98a2b3",
        mask: [this.page.locator("input[type=password]")],
      });
    } catch {
      return; // The page is closing or stuck. The action itself is recorded.
    }
    const taken = { event_seq: seq, t_ms: this.#recorder.elapsed() };
    this.#uploads = this.#uploads.then(async () => {
      try {
        await this.#session.upload(`step-${String(seq).padStart(4, "0")}.jpg`, image, taken);
      } catch (error) {
        this.uploadFailure ??= error;
      }
    });
  }

  uploadsDone(): Promise<void> {
    return this.#uploads;
  }
}

const isRedirect = (response: Response): boolean => response.status() >= 300 && response.status() < 400;
const isTimeout = (error: unknown): boolean => error instanceof Error && error.name === "TimeoutError";
export const firstLine = (error: unknown): string =>
  (error instanceof Error ? error.message : String(error)).split("\n", 1)[0] ?? "";
