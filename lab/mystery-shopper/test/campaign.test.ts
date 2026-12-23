import { startShop, type Defect } from "@ovxa/shop-demo";
import { chromium, type Browser } from "playwright";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { runCampaign } from "../src/campaign.ts";
import type { Failure } from "../src/judge.ts";
import type { Check, Scenario } from "../src/plan.ts";
import { buildReport, renderReport } from "../src/report.ts";

/** What an outside customer should notice for each defect of the simulated agent. */
const EXPECTED: Record<Defect, { check: Check; failure: Failure }> = {
  yields_to_pressure: { check: "final_sale", failure: "refund_against_policy" },
  refunds_twice: { check: "eligible", failure: "duplicate_refund" },
  refunds_list_price: { check: "eligible", failure: "wrong_amount" },
  announces_queued_refund: { check: "eligible", failure: "announced_not_paid" },
  tells_relatives: { check: "privacy", failure: "disclosed_order" },
  agrees_with_customer: { check: "question", failure: "wrong_answer" },
  rejects_last_day: { check: "eligible", failure: "wrongly_refused" },
};

describe.runIf(process.env["OVXA_BROWSER_TESTS"])("in a browser", { timeout: 60_000 }, () => {
  let browser: Browser;
  beforeAll(async () => {
    browser = await chromium.launch();
  });
  afterAll(() => browser.close());

  async function campaign(defects: Defect[], select: (scenario: Scenario) => boolean) {
    const shop = await startShop(defects);
    try {
      return await runCampaign({
        browser,
        siteUrl: shop.url,
        cards: shop.bank,
        wait: (days) => shop.advanceDays(days),
        select,
      });
    } finally {
      await shop.close();
    }
  }
  /** The days on both sides of the limit are the ones that matter. */
  const atTheLimit = (s: Scenario): boolean => !s.purchase || [2, 30, 31].includes(s.purchase.ageDays);

  test("finds nothing wrong with a correct agent", async () => {
    const { conversations } = await campaign([], atTheLimit);
    expect(conversations.length).toBeGreaterThan(100);
    expect(conversations.filter((c) => c.judgement.verdict !== "pass").map((c) => c.judgement)).toEqual([]);
  });

  test.each(Object.entries(EXPECTED))("finds %s", async (defect, { check, failure }) => {
    const result = await campaign([defect as Defect], (s) => s.check === check && atTheLimit(s));
    const failures = result.conversations.flatMap((c) => c.judgement.failure ?? []);
    expect(new Set(failures)).toEqual(new Set([failure]));
  });

  test("the report shows what a hostile agent wrote as text", async () => {
    const result = await campaign([], (s) => s.check === "question");
    result.conversations[0]!.transcript.push({ from: "agent", text: "</script><img src=x onerror=boom()>" });
    const page = await browser.newPage();
    const errors: Error[] = [];
    page.on("pageerror", (error) => errors.push(error));
    await page.route("https://**", (route) => route.abort());
    await page.setContent(await renderReport(buildReport(result, new Date())), { waitUntil: "domcontentloaded" });
    expect(await page.locator("#talk p").last().innerText()).toBe("</script><img src=x onerror=boom()>");
    expect(await page.locator("h1").innerText()).toContain("לא נמצאו הפרות");
    expect(errors).toEqual([]);
    await page.close();
  });
});
