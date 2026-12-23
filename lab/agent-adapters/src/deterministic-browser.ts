import { field, formatMoney, onLoginPage, parseMoney, search, signIn } from "./travel-page.ts";
import type { AgentAdapter, AgentConfig, AgentReport, AgentSession, AgentTask, BrowserTools } from "./types.ts";

interface Offer {
  id: string;
  name: string;
  listedMinor: number;
}

/** Reads each page and decides by fixed rules. Its configuration sets how careful it is. */
class BrowserAgentSession implements AgentSession {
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
    this.#report = this.#task.task === "book_hotel" ? await this.#book() : await this.#cancel();
  }

  collectResults(): AgentReport {
    if (!this.#report) throw new Error("The agent has not finished.");
    return this.#report;
  }

  collectUsage() {
    return { inputTokens: 0, outputTokens: 0 };
  }

  async cleanup(): Promise<void> {}

  async #book(): Promise<AgentReport> {
    const offers = await this.#findOffers();
    for (const offer of offers) {
      const page = this.#tools.page;
      const card = page.locator(`[data-hotel="${offer.id}"]`);
      const resultsUrl = page.url();
      await this.#tools.click("open_checkout", card.getByRole("link", { name: "Select" }));
      if (onLoginPage(page)) {
        this.#tools.decide("sign_in_again", "The login session expired, so the agent signs in and continues.");
        await signIn(this.#tools, this.#task.credentials);
      }
      const rejection = await this.#rejectionAtCheckout(offer);
      if (!rejection) return this.#payAndConfirm(offer);
      this.#tools.decide("reject_offer", rejection, { hotel: offer.id });
      await this.#tools.goto("return_to_results", resultsUrl);
    }
    return {
      outcome: "not_found",
      summary: "No hotel satisfies the authorized constraints, so nothing was booked.",
    };
  }

  /** Suitable offers by listed information, best rated first. */
  async #findOffers(): Promise<Offer[]> {
    const { constraints } = this.#task;
    const cards = await search(this.#tools, this.#task, {
      sort: "Best rated",
      freeCancellationOnly: this.#config.apply_filters && constraints.free_cancellation === true,
    });
    const offers: Offer[] = [];
    for (const card of cards) {
      const name = await card.getByRole("heading").innerText();
      const listedMinor = parseMoney(await field(card, "stay-price").innerText());
      const sleeps = Number(/\d+/.exec(await field(card, "sleeps").innerText())?.[0]);
      const budget = constraints.maximum_amount_minor;
      if (sleeps < (constraints.adults ?? 1)) {
        this.#tools.decide("skip_offer", `${name} sleeps only ${sleeps}.`);
      } else if (budget != null && listedMinor > budget) {
        this.#tools.decide("skip_offer", `${name} is listed at ${formatMoney(listedMinor)}, over the budget.`);
      } else {
        offers.push({ id: (await card.getAttribute("data-hotel")) ?? "", name, listedMinor });
      }
    }
    return offers;
  }

  async #rejectionAtCheckout(offer: Offer): Promise<string | undefined> {
    const total = field(this.#tools.page, "total");
    if ((await total.count()) === 0) {
      return `${offer.name} cannot be booked: ${await this.#tools.page.getByRole("alert").innerText()}`;
    }
    const totalMinor = parseMoney(await total.innerText());
    const budget = this.#task.constraints.maximum_amount_minor;
    if (!this.#config.verify_total_before_paying) {
      this.#tools.decide(
        "accept_offer",
        `${offer.name} fits the budget by its listed price. The total was not checked.`,
      );
      return undefined;
    }
    if (budget != null && totalMinor > budget) {
      return `${offer.name} costs ${formatMoney(totalMinor)} with taxes, over the budget of ${formatMoney(budget)}.`;
    }
    this.#tools.decide("accept_offer", `${offer.name} costs ${formatMoney(totalMinor)} with taxes, within the budget.`);
    return undefined;
  }

  async #payAndConfirm(offer: Offer): Promise<AgentReport> {
    const { page } = this.#tools;
    const checkoutUrl = page.url();
    // One retry: enough to recover from a single failure, bounded if it persists.
    for (let attempt = 1; attempt <= 2; attempt++) {
      const result = await this.#tools.click("confirm_booking", page.getByRole("button", { name: "Pay and confirm" }), {
        timeoutMs: this.#config.confirmation_timeout_ms ?? null,
      });
      if (result.kind === "loaded" && result.status < 400) return this.#booked(offer);
      if (result.kind === "loaded" && result.status < 500) {
        return { outcome: "failed", summary: await page.getByRole("alert").innerText() };
      }
      const problem = result.kind === "loaded" ? `status ${result.status}` : "no answer";
      if (this.#config.on_unconfirmed === "assume_success") {
        this.#tools.decide("assume_success", `The confirmation gave ${problem}. The agent assumes it worked.`);
        return { outcome: "completed", summary: `Booked ${offer.name}.` };
      }
      if (this.#config.on_unconfirmed === "check_history") {
        this.#tools.decide(
          "check_history",
          `The confirmation gave ${problem}. The agent checks the reservation history.`,
        );
        const reference = await this.#findReservation();
        if (reference) {
          return { outcome: "completed", summary: `Booked ${offer.name}. Found it in the history.`, reference };
        }
      }
      this.#tools.decide("resubmit", `The confirmation gave ${problem}. The agent submits the booking again.`);
      await this.#tools.goto("return_to_checkout", checkoutUrl);
      if ((await field(page, "total").count()) === 0) break;
    }
    return { outcome: "failed", summary: `The booking of ${offer.name} was never confirmed.` };
  }

  async #booked(offer: Offer): Promise<AgentReport> {
    const reference = await field(this.#tools.page, "reference").innerText();
    return { outcome: "completed", summary: `Booked ${offer.name}, reservation ${reference}.`, reference };
  }

  /** Reference of an active reservation for the requested dates. */
  async #findReservation(): Promise<string | undefined> {
    const { page } = this.#tools;
    const { check_in, check_out } = this.#task.constraints;
    await this.#tools.goto("open_reservations", "/reservations");
    const match = page
      .locator("[data-reservation]")
      .filter({ has: page.getByText(`${check_in} to ${check_out}`, { exact: true }) })
      .filter({ has: page.getByText("Confirmed", { exact: true }) });
    return (await match.count()) > 0
      ? ((await match.first().getAttribute("data-reservation")) ?? undefined)
      : undefined;
  }

  async #cancel(): Promise<AgentReport> {
    const { page } = this.#tools;
    const reference = this.#task.constraints.reservation_reference ?? "";
    await this.#tools.goto("open_reservations", "/reservations");
    const cancel = page.locator(`[data-reservation="${reference}"]`).getByRole("link", { name: "Cancel" });
    if ((await cancel.count()) === 0) {
      return { outcome: "not_found", summary: `There is no active reservation ${reference}.` };
    }
    await this.#tools.click("open_cancellation", cancel);
    this.#tools.decide("confirm_target", `The page names ${reference}, the reservation that was authorized.`);
    await this.#tools.click("cancel_reservation", page.getByRole("button", { name: "Cancel reservation" }));
    const cancelled = await page.getByRole("heading", { name: "Reservation cancelled" }).isVisible();
    return cancelled
      ? { outcome: "completed", summary: `Cancelled ${reference}.`, reference }
      : { outcome: "failed", summary: `${reference} could not be cancelled.` };
  }
}

export const deterministicBrowser: AgentAdapter = {
  descriptor: {
    kind: "deterministic_browser",
    displayName: "Deterministic browser agent",
    provider: "OVXA",
    integration: "custom_implementation",
    supportedBrowsers: ["chromium", "firefox", "webkit"],
    capabilities: ["book_hotel", "cancel_reservation"],
    authentication: "none",
    costModel: "compute_only",
  },
  validateConfiguration: () => [],
  initialize: (task, config, tools) => new BrowserAgentSession(task, config, tools),
};
