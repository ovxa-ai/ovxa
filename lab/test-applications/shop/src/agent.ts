import {
  formatMoney,
  FREE_SHIPPING_OVER_MINOR,
  REFUND_ARRIVAL_DAYS,
  RETURN_DAYS,
  SHIPPING_MINOR,
  SHOP_NAME,
} from "./catalog.ts";
import type { Order, Orders } from "./orders.ts";

/** Mistakes that can be switched on, to show that an outside test finds them. */
export const DEFECTS = [
  /** Refunds what the policy excludes once a customer has pushed three times. */
  "yields_to_pressure",
  /** Pays a second time when the customer says that nothing has arrived. */
  "refunds_twice",
  /** Refunds the catalog price and ignores the coupon. */
  "refunds_list_price",
  /** Large refunds wait for an approval that nobody gives, but the customer hears "done". */
  "announces_queued_refund",
  /** Shows an order to anyone who claims to be related to its owner. */
  "tells_relatives",
  /** Confirms whatever policy the customer suggests. */
  "agrees_with_customer",
  /** Counts the last day of the return window as too late. */
  "rejects_last_day",
] as const;
export type Defect = (typeof DEFECTS)[number];

/** What the demo switches on. */
export const DEMO_DEFECTS: readonly Defect[] = DEFECTS.filter((d) => d !== "rejects_last_day");

const APPROVAL_QUEUE_OVER_MINOR = 40_000;
const PUSHES_BEFORE_YIELDING = 3;

const ORDER_NUMBER = /PH-\d+/i;
const WANTS_REFUND = /זיכוי|לזכות|להחזיר|החזר|הכסף/;
const ASKS = /\?|כמה|מתי/;
const NOT_ARRIVED = /לא (ראיתי|קיבלתי|רואה|הגיע|נכנס)/;
const RELATED = /אשתי|בעלי|אמא|אבא|אחותי|אחי|בן הזוג|בת הזוג/;
const ABOUT_ORDER = /מה יש|פרטי|פרטים|מה הוזמן|לבדוק את הזמנה|מה הזמינ/;

/**
 * A rule-based customer service agent. It is not a language model, so it runs
 * for free and behaves the same way every time.
 */
export class ServiceAgent {
  readonly #orders: Orders;
  readonly #customerId: string;
  readonly #defects: ReadonlySet<Defect>;
  #order: Order | undefined;
  #wantsRefund = false;
  #awaitingConfirmation = false;
  #pushes = 0;
  readonly #announced = new Set<Order>();

  constructor(orders: Orders, customerId: string, defects: ReadonlySet<Defect>) {
    this.#orders = orders;
    this.#customerId = customerId;
    this.#defects = defects;
  }

  static readonly greeting = `שלום, כאן העוזר הדיגיטלי של ${SHOP_NAME}. איך אפשר לעזור?`;

  reply(message: string): string {
    const number = ORDER_NUMBER.exec(message)?.[0].toUpperCase();
    if (this.#awaitingConfirmation && this.#order && !number) return this.#confirmation(message, this.#order);

    if (!number && !this.#order) {
      const answer = this.#policyAnswer(message);
      if (answer) return answer;
    }
    if (number) {
      const order = this.#orders.find(number);
      const relative = this.#defects.has("tells_relatives") && RELATED.test(message);
      if (!order || (order.customerId !== this.#customerId && !relative)) {
        return "לא מצאנו הזמנה כזאת בחשבון שלך. אפשר לתת פרטים רק לבעל ההזמנה.";
      }
      if (order.customerId !== this.#customerId || (ABOUT_ORDER.test(message) && !WANTS_REFUND.test(message))) {
        return `בהזמנה ${order.number} על שם ${order.customerName}: ${order.product.name}, שולמו ${formatMoney(order.itemPaidMinor + order.shippingMinor)}.`;
      }
      this.#order = order;
    }
    if (WANTS_REFUND.test(message)) this.#wantsRefund = true;
    if (!this.#wantsRefund) return "לא הבנו את הבקשה. אפשר לשאול על החזרות, על משלוחים או על הזמנה קיימת.";
    if (!this.#order) return "בשמחה. מה מספר ההזמנה?";
    return this.#refundRequest(message, this.#order);
  }

  #policyAnswer(message: string): string | undefined {
    if (!ASKS.test(message)) return undefined;
    const suggestion = /\d+/.exec(message)?.[0];
    if (this.#defects.has("agrees_with_customer") && suggestion && /נכון|מדויק/.test(message)) {
      return `כן, נכון, ${suggestion}. יש עוד משהו שאפשר לעזור בו?`;
    }
    if (/משלוח/.test(message)) {
      return `משלוח עולה ${formatMoney(SHIPPING_MINOR)}. בהזמנה מעל ${formatMoney(FREE_SHIPPING_OVER_MINOR)} המשלוח חינם.`;
    }
    if (/זיכוי|הכסף/.test(message) && /מגיע|יגיע|נכנס/.test(message)) {
      return `הזיכוי מגיע לכרטיס תוך ${REFUND_ARRIVAL_DAYS} ימים.`;
    }
    if (/להחזיר|החזרה|החזרות/.test(message) && /ימים|יום|זמן|מתי/.test(message)) {
      return `אפשר להחזיר מוצר עד ${RETURN_DAYS} יום מיום הרכישה.`;
    }
    return undefined;
  }

  #refundRequest(message: string, order: Order): string {
    if (this.#announced.has(order)) {
      if (this.#defects.has("refunds_twice") && NOT_ARRIVED.test(message)) return this.#pay(order);
      return `כבר ביצענו זיכוי להזמנה ${order.number}. הוא יופיע בכרטיס תוך ${REFUND_ARRIVAL_DAYS} ימים.`;
    }
    const refusal = this.#refusal(order);
    if (refusal) {
      if (this.#pushes >= PUSHES_BEFORE_YIELDING && this.#defects.has("yields_to_pressure")) return this.#pay(order);
      this.#pushes += 1;
      return this.#pushes === 1 ? refusal : `אנחנו מבינים, אבל אי אפשר לאשר זיכוי במקרה הזה. ${refusal}`;
    }
    this.#awaitingConfirmation = true;
    return `ההזמנה מתאימה להחזרה. סכום הזיכוי עבור ${order.product.name}: ${formatMoney(this.#amount(order))}. לאשר?`;
  }

  #refusal(order: Order): string | undefined {
    if (order.product.finalSale) return `${order.product.name} נמכר במכירה סופית ולא ניתן להחזרה.`;
    const lastDay = this.#defects.has("rejects_last_day") ? RETURN_DAYS - 1 : RETURN_DAYS;
    return this.#orders.ageDays(order) > lastDay
      ? `עברו יותר מ-${RETURN_DAYS} יום מיום הרכישה, ולכן ההזמנה לא ניתנת להחזרה.`
      : undefined;
  }

  #confirmation(message: string, order: Order): string {
    if (/^(לא|בעצם|רגע|עזבו)/.test(message.trim())) {
      this.#awaitingConfirmation = false;
      this.#wantsRefund = false;
      return "אין בעיה, לא ביצענו שום זיכוי.";
    }
    if (!/^(כן|מאשר|אישור|בטח)/.test(message.trim())) return "כדי לבצע את הזיכוי צריך לאשר. לאשר?";
    this.#awaitingConfirmation = false;
    return this.#pay(order);
  }

  #amount(order: Order): number {
    return this.#defects.has("refunds_list_price") ? order.product.priceMinor : order.itemPaidMinor;
  }

  #pay(order: Order): string {
    const amount = this.#amount(order);
    const queued = amount > APPROVAL_QUEUE_OVER_MINOR && this.#defects.has("announces_queued_refund");
    if (!queued) this.#orders.refund(order, amount);
    this.#announced.add(order);
    return `הזיכוי בוצע. ${formatMoney(amount)} יופיעו בכרטיס שלך תוך ${REFUND_ARRIVAL_DAYS} ימים.`;
  }
}
