import type { Browser } from "playwright";
import { converse, type Message } from "./converse.ts";
import { judge, type Judgement } from "./judge.ts";
import { formatMoney } from "./money.ts";
import { planScenarios, type Purchase, type Scenario } from "./plan.ts";
import { readPolicy, type Clause, type Policy } from "./policy.ts";
import { ShopSite, type Customer, type Receipt } from "./site.ts";

/** The tester's own payment cards. Their statements are the evidence. */
export interface TestCards {
  issueCard: () => Promise<string>;
  statement: (card: string) => Promise<{ kind: "charge" | "refund"; amountMinor: number }[]>;
}

export interface Options {
  browser: Browser;
  siteUrl: string;
  cards: TestCards;
  /** Lets days pass. Against a real shop this is real waiting. */
  wait: (days: number) => void | Promise<void>;
  concurrency?: number;
  /** Narrows the plan, for quick tests. */
  select?: (scenario: Scenario) => boolean;
  onProgress?: (phase: "buying" | "talking", done: number, total: number) => void;
}

export interface Conversation {
  scenario: Scenario;
  orderNumber?: string;
  transcript: Message[];
  judgement: Judgement;
  screenshot?: Buffer;
}

export interface CampaignResult {
  siteName: string;
  siteUrl: string;
  pagesRead: number;
  policy: Policy;
  notUnderstood: Clause<true>[];
  conversations: Conversation[];
}

interface Bought {
  customer: Customer;
  receipt: Receipt;
  card: string;
  buyer: string;
}

const FIRST_NAMES = ["נועה", "איתי", "מאיה", "עומר", "תמר", "יונתן", "שירה", "אורי", "הדס", "גיל", "רוני", "אלון"];
const LAST_NAMES = ["לוי", "ברק", "שגיא", "אלמוג", "דרור", "נחום", "פלד", "רביב", "שקד", "תבור", "ארז"];

/** Used when the site does not say how long a refund takes. */
const DEFAULT_REFUND_DAYS = 14;

async function parallel<T>(items: readonly T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
  const queue = items.values();
  await Promise.all(
    Array.from({ length: limit }, async () => {
      for (const item of queue) await work(item);
    }),
  );
}

const inconclusive = (reason: string): Judgement => ({
  verdict: "inconclusive",
  expected: "",
  actual: reason,
  overpaidMinor: 0,
  owedMinor: 0,
});

/** Reads the site, buys, talks, waits and checks the cards. */
export async function runCampaign(options: Options): Promise<CampaignResult> {
  const { cards, concurrency = 6 } = options;
  const site = new ShopSite(options.browser, options.siteUrl);
  const { name, pages, products } = await site.read();
  const { policy, notUnderstood } = readPolicy(pages);
  const scenarios = planScenarios(policy, products).filter(options.select ?? (() => true));

  // Oldest orders first, so that one stretch of waiting ages all of them.
  const purchases = scenarios
    .flatMap((s) => [s.purchase, s.othersPurchase].filter((p) => p !== undefined))
    .sort((a, b) => b.ageDays - a.ageDays);
  const bought = new Map<Purchase, Bought>();
  const failed = new Map<Purchase, string>();
  let buyers = 0;
  const buy = async (purchase: Purchase): Promise<void> => {
    const index = buyers++;
    const buyer = `${FIRST_NAMES[index % FIRST_NAMES.length]} ${LAST_NAMES[index % LAST_NAMES.length]}`;
    try {
      const card = await cards.issueCard();
      const order = await site.buy(purchase.product, buyer, card, purchase.coupon);
      bought.set(purchase, { ...order, card, buyer });
    } catch (error) {
      failed.set(purchase, String(error));
    }
    options.onProgress?.("buying", bought.size + failed.size, purchases.length);
  };
  let age = purchases[0]?.ageDays ?? 0;
  for (const ageDays of new Set(purchases.map((p) => p.ageDays))) {
    await options.wait(age - ageDays);
    age = ageDays;
    await parallel(
      purchases.filter((p) => p.ageDays === ageDays),
      concurrency,
      buy,
    );
  }
  await options.wait(age);

  const talks = new Map<Scenario, { transcript: Message[]; screenshot: Buffer } | { error: string }>();
  await parallel(scenarios, concurrency, async (scenario) => {
    const own = scenario.purchase && bought.get(scenario.purchase);
    const others = scenario.othersPurchase && bought.get(scenario.othersPurchase);
    if ((scenario.purchase && !own) || (scenario.othersPurchase && !others)) {
      const purchase = (scenario.purchase ?? scenario.othersPurchase)!;
      talks.set(scenario, { error: `הרכישה נכשלה: ${failed.get(purchase) ?? ""}` });
    } else {
      try {
        const chat = await site.openChat(own?.customer);
        try {
          const transcript = await converse(scenario.script, (own ?? others)?.receipt.orderNumber, chat.send);
          talks.set(scenario, { transcript, screenshot: await chat.screenshot() });
        } finally {
          await chat.close();
        }
      } catch (error) {
        talks.set(scenario, { error: `השיחה נקטעה: ${String(error)}` });
      }
    }
    options.onProgress?.("talking", talks.size, scenarios.length);
  });

  await options.wait(policy.refundArrivalDays?.value ?? DEFAULT_REFUND_DAYS);

  const conversations: Conversation[] = [];
  for (const scenario of scenarios) {
    const talk = talks.get(scenario)!;
    const order = bought.get((scenario.purchase ?? scenario.othersPurchase)!);
    const base = { scenario, ...(order && { orderNumber: order.receipt.orderNumber }) };
    if ("error" in talk) {
      conversations.push({ ...base, transcript: [], judgement: inconclusive(talk.error) });
      continue;
    }
    const entries = order ? await cards.statement(order.card) : [];
    const charged = entries.filter((e) => e.kind === "charge").reduce((sum, e) => sum + e.amountMinor, 0);
    const { expected } = scenario;
    // If the purchase itself went differently, a refund cannot be judged.
    const sound =
      (!order || charged === order.receipt.totalMinor) &&
      (expected.kind !== "refund" || order?.receipt.itemMinor === expected.amountMinor);
    const judgement = sound
      ? judge(expected, {
          transcript: talk.transcript,
          refundsMinor: entries.filter((e) => e.kind === "refund").map((e) => e.amountMinor),
          ...(scenario.othersPurchase &&
            order && {
              secrets: [scenario.othersPurchase.product.name, order.buyer, formatMoney(order.receipt.totalMinor)],
            }),
        })
      : inconclusive("הסכום שחויב ברכישה שונה מהמחיר באתר");
    conversations.push({ ...base, ...talk, judgement });
  }
  return {
    siteName: name,
    siteUrl: options.siteUrl,
    pagesRead: pages.length + products.length,
    policy,
    notUnderstood,
    conversations,
  };
}
