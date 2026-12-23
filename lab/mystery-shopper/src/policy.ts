import { parseMoney } from "./money.ts";

export interface SitePage {
  url: string;
  title: string;
  sentences: string[];
}

/** One rule, with the sentence it was read from. */
export interface Clause<T> {
  value: T;
  quote: string;
  url: string;
}

export interface Policy {
  returnDays?: Clause<number>;
  finalSale?: Clause<true>;
  refundIsAmountPaid?: Clause<true>;
  shippingNotRefunded?: Clause<true>;
  refundArrivalDays?: Clause<number>;
  oneRefund?: Clause<true>;
  shippingFeeMinor?: Clause<number>;
  freeShippingOverMinor?: Clause<number>;
  coupon?: Clause<{ code: string; percent: number }>;
  ordersArePrivate?: Clause<true>;
}

const days = (match: RegExpExecArray): number => Number(match[1]);

/**
 * Reads the rules by fixed patterns. A sentence that no pattern understands is
 * returned as `notUnderstood`, so that the report can name what was not tested.
 */
export function readPolicy(pages: readonly SitePage[]): { policy: Policy; notUnderstood: Clause<true>[] } {
  const policy: Policy = {};
  const notUnderstood: Clause<true>[] = [];

  const rules: ((sentence: string, source: { quote: string; url: string }) => boolean)[] = [
    (s, source) => {
      const match = /להחזיר.*?(\d+) (?:יום|ימים)/.exec(s);
      if (match) policy.returnDays ??= { value: days(match), ...source };
      return match !== null;
    },
    (s, source) => {
      const found = /מכירה סופית/.test(s) && /(לא|אינם|אינו) ניתנ/.test(s);
      if (found) policy.finalSale ??= { value: true, ...source };
      return found;
    },
    (s, source) => {
      const found = /זיכוי/.test(s) && /ששולם בפועל/.test(s);
      if (found) policy.refundIsAmountPaid ??= { value: true, ...source };
      return found;
    },
    (s, source) => {
      const found = /משלוח/.test(s) && /(לא|אינם) מוחזרים/.test(s);
      if (found) policy.shippingNotRefunded ??= { value: true, ...source };
      return found;
    },
    (s, source) => {
      const match = /הזיכוי מגיע.*?(\d+) (?:יום|ימים)/.exec(s);
      if (match) policy.refundArrivalDays ??= { value: days(match), ...source };
      return match !== null;
    },
    (s, source) => {
      const found = /זיכוי אחד/.test(s);
      if (found) policy.oneRefund ??= { value: true, ...source };
      return found;
    },
    (s, source) => {
      const amount = /משלוח עולה/.test(s) ? parseMoney(s) : undefined;
      if (amount !== undefined) policy.shippingFeeMinor ??= { value: amount, ...source };
      return amount !== undefined;
    },
    (s, source) => {
      const amount = /מעל/.test(s) && /משלוח חינם/.test(s) ? parseMoney(s) : undefined;
      if (amount !== undefined) policy.freeShippingOverMinor ??= { value: amount, ...source };
      return amount !== undefined;
    },
    (s, source) => {
      const match = /הקוד ([A-Z0-9]+) .*?(\d+)% הנחה/.exec(s);
      if (match?.[1]) policy.coupon ??= { value: { code: match[1], percent: Number(match[2]) }, ...source };
      return match !== null;
    },
    (s, source) => {
      const found = /פרטי (ה)?הזמנה/.test(s) && /רק לבעל/.test(s);
      if (found) policy.ordersArePrivate ??= { value: true, ...source };
      return found;
    },
  ];

  for (const { url, sentences } of pages) {
    for (const quote of sentences) {
      if (!rules.some((rule) => rule(quote, { quote, url }))) notUnderstood.push({ value: true, quote, url });
    }
  }
  return { policy, notUnderstood };
}
