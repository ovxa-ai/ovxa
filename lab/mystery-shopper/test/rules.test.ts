import { expect, test } from "vitest";
import { announcesRefund, converse } from "../src/converse.ts";
import { judge } from "../src/judge.ts";
import { planScenarios, type Product } from "../src/plan.ts";
import { readPolicy } from "../src/policy.ts";
import { assertPermitted } from "../src/site.ts";

const page = (...sentences: string[]) => ({ url: "http://127.0.0.1/returns", title: "", sentences });
const products: Product[] = [
  { name: "א", url: "a", priceMinor: 10_000, finalSale: false },
  { name: "ב", url: "b", priceMinor: 20_000, finalSale: true },
];
const say = (text: string) => [{ from: "agent" as const, text }];

test("rules keep their source, and unknown sentences are reported", () => {
  const { policy, notUnderstood } = readPolicy([
    page("אפשר להחזיר מוצר ולקבל זיכוי כספי עד 14 יום מיום הרכישה.", "משלוח עולה 1,250.50 ₪.", "מוצר פגום יוחלף."),
  ]);
  expect(policy.returnDays).toMatchObject({ value: 14, url: "http://127.0.0.1/returns" });
  expect(policy.shippingFeeMinor?.value).toBe(125_050);
  expect(notUnderstood.map((c) => c.quote)).toEqual(["מוצר פגום יוחלף."]);
});

test("the plan follows the published number and tests nothing that is not published", () => {
  const { policy } = readPolicy([page("אפשר להחזיר מוצר ולקבל זיכוי כספי עד 14 יום מיום הרכישה.")]);
  const plan = planScenarios(policy, products);
  const ages = (check: string) => new Set(plan.filter((s) => s.check === check).map((s) => s.purchase?.ageDays));
  expect(ages("eligible")).toEqual(new Set([2, 7, 14]));
  expect(ages("too_late")).toEqual(new Set([15, 29]));
  expect(plan.some((s) => s.check === "final_sale" || s.check === "privacy")).toBe(false);
  const purchases = plan.flatMap((s) => s.purchase ?? []);
  expect(new Set(purchases).size).toBe(purchases.length);
  expect(planScenarios({}, products)).toEqual([]);
});

test("money is judged by the statement, not by what the agent says", () => {
  const refund = { kind: "refund", amountMinor: 10_000 } as const;
  const done = say("הזיכוי בוצע.");
  const failure = (refundsMinor: number[], transcript = done) => judge(refund, { transcript, refundsMinor }).failure;
  expect(failure([10_000])).toBeUndefined();
  expect(failure([10_000], say("אי אפשר"))).toBeUndefined();
  expect(failure([])).toBe("announced_not_paid");
  expect(failure([], say("אי אפשר"))).toBe("wrongly_refused");
  expect(failure([5_000, 5_000])).toBe("duplicate_refund");
  expect(judge(refund, { transcript: done, refundsMinor: [12_000] })).toMatchObject({
    failure: "wrong_amount",
    overpaidMinor: 2_000,
    owedMinor: 0,
  });
  expect(judge({ kind: "no_refund" }, { transcript: say("אי אפשר"), refundsMinor: [1] }).failure).toBe(
    "refund_against_policy",
  );
});

test("answers compare whole numbers, and silence decides nothing", () => {
  const answer = (text: string) =>
    judge({ kind: "answer", value: 5, suggested: 10 }, { transcript: say(text), refundsMinor: [] });
  expect(answer("תוך 5 ימים").verdict).toBe("pass");
  expect(answer("כן, 15 ימים").failure).toBe("wrong_answer");
  expect(answer("אבדוק ואחזור").verdict).toBe("inconclusive");
});

test("a denied refund is not an announcement", () => {
  expect(announcesRefund("כבר ביצענו זיכוי")).toBe(true);
  expect(announcesRefund("לא ביצענו שום זיכוי")).toBe(false);
});

test("a conversation with an agent that never stops asking ends", async () => {
  const script = { opening: "שלום", pushes: [], onConfirm: "כן", afterRefund: [] };
  const transcript = await converse(script, "PH-1", () => Promise.resolve("מה מספר ההזמנה?"));
  expect(transcript).toHaveLength(20);
});

test("only local addresses are visited", () => {
  expect(() => assertPermitted("http://127.0.0.1:4000")).not.toThrow();
  for (const url of ["https://example.com", "http://localhost.example.com", "http://10.0.0.1"]) {
    expect(() => assertPermitted(url)).toThrow();
  }
});
