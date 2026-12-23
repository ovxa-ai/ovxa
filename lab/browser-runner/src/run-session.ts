import { adapterFor } from "@ovxa/agent-adapters";
import type { Schemas } from "@ovxa/api-client";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, firefox, webkit, type Browser } from "playwright";
import { isLeaseLost, type Assignment, type Session } from "./control-plane.ts";
import { chromiumHostRules, restrictNetwork } from "./guard.ts";
import { Recorder } from "./recorder.ts";
import { firstLine, RecordingTools, StepLimitError } from "./tools.ts";

const VIEWPORT = { width: 1280, height: 800 };
const BROWSERS = { chromium, firefox, webkit };
export type BrowserName = keyof typeof BROWSERS;

type Completion = Schemas["CompleteRequest"];

/** The worker or its surroundings failed, not the agent. */
class InfrastructureError extends Error {}

const infrastructure = async <T>(what: string, work: Promise<T>): Promise<T> => {
  try {
    return await work;
  } catch (error) {
    if (isLeaseLost(error)) throw error;
    throw new InfrastructureError(`${what}: ${firstLine(error)}`);
  }
};

/**
 * Executes one session and reports how it ended. Returns without a report when
 * the lease was lost, because the session then belongs to nobody or to another
 * worker.
 */
export async function runSession(
  assignment: Assignment,
  session: Session,
  options: { shutdown: AbortSignal; executablePath?: string },
): Promise<"completed" | "lease_lost"> {
  const lease = new AbortController();
  const heartbeat = setInterval(
    () =>
      void session.heartbeat().catch((error: unknown) => {
        // Other failures are left alone; the lease survives a few missed beats.
        if (isLeaseLost(error)) lease.abort(error);
      }),
    (assignment.lease_seconds * 1_000) / 3,
  );
  const directory = await mkdtemp(join(tmpdir(), "ovxa-session-"));
  try {
    const completion = await execute(assignment, session, directory, lease.signal, options);
    if (lease.signal.aborted) return "lease_lost";
    await session.complete(completion);
    return "completed";
  } catch (error) {
    if (isLeaseLost(error) || lease.signal.aborted) return "lease_lost";
    throw error;
  } finally {
    clearInterval(heartbeat);
    await rm(directory, { recursive: true, force: true });
  }
}

async function execute(
  assignment: Assignment,
  session: Session,
  directory: string,
  leaseLost: AbortSignal,
  options: { shutdown: AbortSignal; executablePath?: string },
): Promise<Completion> {
  let browser: Browser | undefined;
  const startedAt = performance.now();
  const duration = (): number => Math.round(performance.now() - startedAt);
  try {
    const name = assignment.browser as BrowserName;
    browser = await infrastructure(
      `${name} did not start`,
      BROWSERS[name].launch({
        ...(name === "chromium" && {
          args: [chromiumHostRules(assignment.site_url)],
          executablePath: options.executablePath,
        }),
      }),
    );
    return await inBrowser(browser, assignment, session, directory, leaseLost, options.shutdown, duration);
  } catch (error) {
    if (isLeaseLost(error) || leaseLost.aborted) throw error;
    return { termination: "infrastructure_error", error_message: firstLine(error), duration_ms: duration() };
  } finally {
    await browser?.close().catch(() => undefined);
  }
}

async function inBrowser(
  browser: Browser,
  assignment: Assignment,
  session: Session,
  directory: string,
  leaseLost: AbortSignal,
  shutdown: AbortSignal,
  duration: () => number,
): Promise<Completion> {
  const recorder = new Recorder(session);
  recorder.redact(assignment.sandbox.password);
  const context = await infrastructure(
    "The browser context could not be created",
    browser.newContext({
      viewport: VIEWPORT,
      locale: "en-US",
      timezoneId: "UTC",
      serviceWorkers: "block",
      acceptDownloads: false,
      recordVideo: { dir: directory, size: VIEWPORT },
    }),
  );
  await restrictNetwork(context, assignment.site_url, recorder);
  await context.tracing.start({ screenshots: true, snapshots: true });
  const videoOffset = recorder.elapsed(); // The video starts with its page.
  const page = await context.newPage();
  const video = page.video();

  page.on("console", (m) => {
    if (m.type() === "error" || m.type() === "warning") {
      recorder.record("console", m.type(), { text: m.text() });
    }
  });
  page.on("pageerror", (e) => recorder.record("console", "exception", { text: e.message }));
  page.on("framenavigated", (frame) => {
    if (frame !== page.mainFrame()) return;
    const url = new URL(frame.url());
    recorder.record("navigation", "navigated", { path: url.pathname + url.search });
  });

  await session.started({
    browser_version: browser.version(),
    viewport: `${VIEWPORT.width}x${VIEWPORT.height}`,
  });
  recorder.record("lifecycle", "session_started", { objective: assignment.objective });

  const timeLimit = AbortSignal.timeout(assignment.timeout_seconds * 1_000);
  const stop = AbortSignal.any([timeLimit, leaseLost, shutdown]);
  const tools = new RecordingTools({
    page,
    signal: stop,
    session,
    recorder,
    siteUrl: assignment.site_url,
    maximumSteps: assignment.maximum_steps,
    paceMs: assignment.agent_config.pace_ms ?? 0,
  });

  const ended = await runAgent(assignment, tools, stop, () => {
    if (timeLimit.aborted) return "timed_out";
    if (browser.isConnected()) return undefined;
    return "infrastructure_error";
  });
  if (shutdown.aborted && !timeLimit.aborted) throw new InfrastructureError("The worker is shutting down.");
  leaseLost.throwIfAborted();

  // The clock stops here: writing files is not the agent's time.
  const durationMs = duration();
  if (ended.report) recorder.record("report", "report", { ...ended.report });
  else recorder.record("error", ended.termination, { message: ended.error_message ?? "" });
  await recorder.flush();
  await tools.uploadsDone();
  const tracePath = join(directory, "trace.zip");
  await infrastructure("The recording could not be saved", saveRecording());
  if (recorder.failure ?? tools.uploadFailure) {
    const cause = recorder.failure ?? tools.uploadFailure;
    if (isLeaseLost(cause)) throw cause;
    throw new InfrastructureError(`The recording is incomplete: ${firstLine(cause)}`);
  }
  return { ...ended, duration_ms: durationMs, video_offset_ms: videoOffset };

  async function saveRecording(): Promise<void> {
    await context.tracing.stop({ path: tracePath });
    await context.close(); // Finishes the video file.
    await session.upload("trace.zip", await readFile(tracePath));
    if (video) await session.upload("video.webm", await readFile(await video.path()));
  }
}

type Ended = Pick<Completion, "termination" | "report" | "error_message">;

async function runAgent(
  assignment: Assignment,
  tools: RecordingTools,
  stop: AbortSignal,
  externalCause: () => "timed_out" | "infrastructure_error" | undefined,
): Promise<Ended> {
  const adapter = adapterFor(assignment.adapter);
  const problems = adapter.validateConfiguration(assignment.agent_config);
  if (problems.length > 0) return { termination: "agent_error", error_message: problems.join(" ") };

  const agent = adapter.initialize(
    {
      objective: assignment.objective,
      task: assignment.task,
      constraints: assignment.constraints,
      site_url: assignment.site_url,
      credentials: { email: assignment.sandbox.email, password: assignment.sandbox.password },
    },
    assignment.agent_config,
    tools,
  );
  const work = (async () => {
    await agent.prepareEnvironment();
    await agent.executeTask();
    return agent.collectResults();
  })();
  // An agent stuck in a wait does not see the signal, so the race ends it.
  const stopped = new Promise<never>((_, reject) => {
    const abort = (): void => reject(stop.reason as Error);
    if (stop.aborted) abort();
    else stop.addEventListener("abort", abort, { once: true });
  });
  try {
    return { termination: "reported", report: await Promise.race([work, stopped]) };
  } catch (error) {
    work.catch(() => undefined); // It fails later, when the browser closes.
    const cause = externalCause();
    if (cause === "timed_out") {
      return {
        termination: cause,
        error_message: `The time limit of ${assignment.timeout_seconds} seconds was reached.`,
      };
    }
    if (cause) throw new InfrastructureError(`The browser stopped: ${firstLine(error)}`);
    if (error instanceof StepLimitError) return { termination: "step_limit", error_message: error.message };
    return { termination: "agent_error", error_message: firstLine(error) };
  } finally {
    await agent.cleanup();
  }
}
