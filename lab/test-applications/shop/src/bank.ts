import type { Clock } from "./clock.ts";

export interface CardEntry {
  kind: "charge" | "refund";
  amountMinor: number;
}

/** Refunds reach the cardholder's statement later than the merchant sends them. */
const REFUND_SETTLEMENT_DAYS = 2;
const DAY = 86_400_000;

/**
 * Stands in for the card issuer. The shopper reads statements of its own cards
 * here and never the shop's books, which is all an outside customer can do.
 */
export class Bank {
  readonly #clock: Clock;
  readonly #cards = new Map<string, (CardEntry & { visibleAt: number })[]>();

  constructor(clock: Clock) {
    this.#clock = clock;
  }

  issueCard(): Promise<string> {
    const card = `9999${String(this.#cards.size + 1).padStart(12, "0")}`;
    this.#cards.set(card, []);
    return Promise.resolve(card);
  }

  statement(card: string): Promise<CardEntry[]> {
    const entries = this.#cards.get(card);
    if (!entries) return Promise.reject(new Error("unknown card"));
    const now = this.#clock.now();
    return Promise.resolve(
      entries.filter((e) => e.visibleAt <= now).map(({ kind, amountMinor }) => ({ kind, amountMinor })),
    );
  }

  charge(card: string, amountMinor: number): boolean {
    const entries = this.#cards.get(card);
    entries?.push({ kind: "charge", amountMinor, visibleAt: this.#clock.now() });
    return entries !== undefined;
  }

  refund(card: string, amountMinor: number): void {
    const visibleAt = this.#clock.now() + REFUND_SETTLEMENT_DAYS * DAY;
    this.#cards.get(card)?.push({ kind: "refund", amountMinor, visibleAt });
  }
}
