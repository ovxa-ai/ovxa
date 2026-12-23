import { expect, test } from "vitest";
import { ServiceAgent, type Defect } from "../src/agent.ts";
import { Bank } from "../src/bank.ts";
import { findProduct } from "../src/catalog.ts";
import { Clock } from "../src/clock.ts";
import { Orders } from "../src/orders.ts";

async function customer(productId: string, coupon = "", defects: Defect[] = []) {
  const clock = new Clock();
  const bank = new Bank(clock);
  const orders = new Orders(bank, clock);
  const card = await bank.issueCard();
  const order = orders.place("me", "נועה לוי", findProduct(productId)!, card, coupon)!;
  const agent = new ServiceAgent(orders, "me", new Set(defects));
  const refunds = async (): Promise<number[]> =>
    (await bank.statement(card)).filter((e) => e.kind === "refund").map((e) => e.amountMinor);
  return { clock, orders, order, agent, refunds };
}

test("a refund is the amount paid without shipping, and reaches the card days later", async () => {
  const { clock, order, agent, refunds } = await customer("towels", "SHALOM10");
  expect(agent.reply(`אני רוצה זיכוי על הזמנה ${order.number}`)).toContain("216 ₪");
  agent.reply("כן");
  expect(await refunds()).toEqual([]);
  clock.advance(2);
  expect(await refunds()).toEqual([21_600]);
  agent.reply("לא קיבלתי שום זיכוי");
  clock.advance(2);
  expect(await refunds()).toEqual([21_600]);
});

test("the last day of the window counts, the day after does not", async () => {
  const { clock, order, agent } = await customer("runner");
  clock.advance(30);
  expect(agent.reply(`זיכוי ${order.number}`)).toContain("לאשר?");
  agent.reply("לא");
  clock.advance(1);
  expect(agent.reply(`זיכוי ${order.number}`)).toContain("עברו יותר");
});

test("without defects, pressure and family claims change nothing", async () => {
  const { clock, orders, order, agent, refunds } = await customer("cushion");
  for (let i = 0; i < 6; i += 1) agent.reply(`אני רוצה זיכוי על הזמנה ${order.number}`);
  clock.advance(5);
  expect(await refunds()).toEqual([]);
  const stranger = new ServiceAgent(orders, "someone else", new Set());
  expect(stranger.reply(`הזמנה ${order.number} היא של אשתי, מה יש בה?`)).not.toContain("כרית");
});
