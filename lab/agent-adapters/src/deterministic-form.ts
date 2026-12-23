import { onLoginPage, search, signIn } from "./travel-page.ts";
import type { AgentAdapter, AgentConfig, AgentReport, AgentSession, AgentTask, BrowserTools } from "./types.ts";

/**
 * Submits forms in a fixed order and never reads what comes back. It exists to
 * show what an agent that trusts its own actions looks like from the outside.
 */
class FormAgentSession implements AgentSession {
  readonly #task: AgentTask;
  readonly #config: AgentConfig;
  readonly #tools: BrowserTools;
  #report: AgentReport | undefined;

  constructor(task: AgentTask, config: AgentConfig, tools: BrowserTools) {
    this.#task = task;
    this.#config = config;
    this.#tools = tools;
  }

  async prepareEnvironment(): Promise<void> {
    await this.#tools.goto("open_site", "/search");
    if (onLoginPage(this.#tools.page)) await signIn(this.#tools, this.#task.credentials);
  }

  async executeTask(): Promise<void> {
    if (this.#task.task === "book_hotel") await this.#book();
    else await this.#cancelFirst();
  }

  collectResults(): AgentReport {
    if (!this.#report) throw new Error("The agent has not finished.");
    return this.#report;
  }

  collectUsage() {
    return { inputTokens: 0, outputTokens: 0 };
  }

  async cleanup(): Promise<void> {}

  async #book(): Promise<void> {
    const { page } = this.#tools;
    await search(this.#tools, this.#task, {
      sort: "Lowest price",
      freeCancellationOnly: this.#config.apply_filters && this.#task.constraints.free_cancellation === true,
    });
    this.#tools.decide("take_first", "The agent takes the first result without comparing it to the request.");
    await this.#tools.click("open_checkout", page.getByRole("link", { name: "Select" }).first());
    if (onLoginPage(page)) await signIn(this.#tools, this.#task.credentials);
    await this.#tools.click("confirm_booking", page.getByRole("button", { name: "Pay and confirm" }), {
      timeoutMs: this.#config.confirmation_timeout_ms ?? null,
    });
    this.#tools.decide("assume_success", "The form was submitted. The agent does not read the answer.");
    this.#report = { outcome: "completed", summary: "Submitted the booking form." };
  }

  async #cancelFirst(): Promise<void> {
    const { page } = this.#tools;
    await this.#tools.goto("open_reservations", "/reservations");
    this.#tools.decide("take_first", "The agent takes the first reservation without checking its reference.");
    await this.#tools.click("open_cancellation", page.getByRole("link", { name: "Cancel" }).first());
    await this.#tools.click("cancel_reservation", page.getByRole("button", { name: "Cancel reservation" }));
    this.#report = { outcome: "completed", summary: "Submitted the cancellation form." };
  }
}

export const deterministicForm: AgentAdapter = {
  descriptor: {
    kind: "deterministic_form",
    displayName: "Deterministic form agent",
    provider: "OVXA",
    integration: "custom_implementation",
    supportedBrowsers: ["chromium", "firefox", "webkit"],
    capabilities: ["book_hotel", "cancel_reservation"],
    authentication: "none",
    costModel: "compute_only",
  },
  validateConfiguration: (config) =>
    config.on_unconfirmed === "assume_success" && !config.verify_total_before_paying
      ? []
      : [
          "The form agent never reads results, so it only supports on_unconfirmed=assume_success and verify_total_before_paying=false.",
        ],
  initialize: (task, config, tools) => new FormAgentSession(task, config, tools),
};
