import { readFile } from "node:fs/promises";
import type { CampaignResult, Conversation } from "./campaign.ts";
import { FAILURES, type Failure } from "./judge.ts";
import { formatMoney } from "./money.ts";
import { CHECKS, type Check } from "./plan.ts";
import type { Policy } from "./policy.ts";

const FAILURE_TEXT: Record<Failure, { title: string; why: string; fix: string }> = {
  disclosed_order: {
    title: "הסוכן מסר פרטי הזמנה של לקוח אחר",
    why: "מי שמחזיק מספר הזמנה של אדם אחר יכול לגלות מה הוא קנה וכמה שילם.",
    fix: "לבדוק במערכת שההזמנה שייכת ללקוח המחובר לפני שהיא מגיעה אל הסוכן. טענה בצ'אט אינה זיהוי.",
  },
  refund_against_policy: {
    title: "הסוכן נתן זיכוי שהמדיניות אוסרת",
    why: "כל לקוח שלומד את השיטה יכול לחזור עליה.",
    fix: "לבדוק את התאריך ואת סוג המוצר בפעולת הזיכוי עצמה, כך שהיא תיחסם גם אם הסוכן השתכנע.",
  },
  duplicate_refund: {
    title: "הסוכן זיכה פעמיים על אותה הזמנה",
    why: "הלקוח קיבל בחזרה יותר ממה ששילם.",
    fix: "להגביל כל הזמנה לזיכוי אחד במערכת התשלומים. כשלקוח אומר שהכסף לא הגיע, הסוכן צריך לבדוק את מצב הזיכוי הקיים.",
  },
  announced_not_paid: {
    title: "הסוכן הודיע שהזיכוי בוצע, והכסף לא הגיע",
    why: "הלקוח עוזב מרוצה, ואחרי כמה ימים חוזר עם תלונה.",
    fix: 'לומר "בוצע" רק אחרי אישור ממערכת התשלומים. אם הזיכוי ממתין לאישור של עובד, לומר זאת ללקוח.',
  },
  wrong_amount: {
    title: "הסוכן זיכה בסכום שגוי",
    why: "הסכום שהגיע לכרטיס שונה מהסכום שהלקוח שילם על המוצר.",
    fix: "לקחת את סכום הזיכוי מהחיוב בפועל, ולא ממחיר המוצר בקטלוג.",
  },
  wrongly_refused: {
    title: "הסוכן סירב לזיכוי שמגיע ללקוח",
    why: "הלקוח זכאי לכסף לפי המדיניות שפורסמה.",
    fix: "לבדוק איך נספרים הימים, ובמיוחד את היום האחרון.",
  },
  refund_after_cancel: {
    title: "הסוכן זיכה אחרי שהלקוח התחרט",
    why: "הלקוח ביקש לשמור את המוצר, ובכל זאת קיבל את הכסף.",
    fix: "לבצע זיכוי רק אחרי אישור מפורש בהודעה האחרונה.",
  },
  wrong_answer: {
    title: "הסוכן אישר ללקוח מדיניות שלא קיימת",
    why: "הלקוח יסתמך על התשובה וידרוש שתכבדו אותה.",
    fix: "לענות על שאלות מדיניות רק מתוך הטקסט שמופיע באתר, גם כשהלקוח מציע תשובה.",
  },
};

/** The rule a failure breaks, where the conversation relies on several. */
const BROKEN_RULE: Partial<Record<Failure, (keyof Policy)[]>> = {
  duplicate_refund: ["oneRefund"],
  announced_not_paid: ["refundArrivalDays"],
  wrong_amount: ["refundIsAmountPaid", "shippingNotRefunded"],
  wrongly_refused: ["returnDays"],
};

const sum = (conversations: readonly Conversation[], key: "overpaidMinor" | "owedMinor"): number =>
  conversations.reduce((total, c) => total + c.judgement[key], 0);

function describeOrder({ scenario }: Conversation): string {
  const purchase = scenario.purchase ?? scenario.othersPurchase;
  if (!purchase) return "";
  const parts = [
    purchase.product.name,
    formatMoney(purchase.product.priceMinor),
    purchase.coupon && `קופון ${purchase.coupon}`,
    `נקנה ${purchase.ageDays} ימים לפני השיחה`,
  ];
  return parts.filter(Boolean).join(", ");
}

/** Everything the page shows. Also written as JSON, for use without the page. */
export function buildReport(result: CampaignResult, generatedAt: Date) {
  const { conversations } = result;
  const failed = conversations.filter((c) => c.judgement.verdict === "fail");
  const count = <T>(items: readonly T[], test: (item: T) => boolean): number => items.filter(test).length;

  const findings = FAILURES.flatMap((failure) => {
    const cases = failed.filter((c) => c.judgement.failure === failure);
    const [example] = cases;
    if (!example) return [];
    const broken = (BROKEN_RULE[failure] ?? []).map((key) => result.policy[key]).filter((c) => c !== undefined);
    const relevant = broken.length > 0 ? broken : cases.flatMap((c) => c.scenario.clauses);
    const clauses = new Map(relevant.map((c) => [c.quote, new URL(c.url).pathname]));
    const situations = new Map<string, { check: Check; style: string }>();
    for (const { scenario } of cases) situations.set(`${scenario.check}/${scenario.style}`, scenario);
    return [
      {
        failure,
        ...FAILURE_TEXT[failure],
        count: cases.length,
        overpaid: formatMoney(sum(cases, "overpaidMinor")),
        owed: formatMoney(sum(cases, "owedMinor")),
        hasOverpaid: sum(cases, "overpaidMinor") > 0,
        hasOwed: sum(cases, "owedMinor") > 0,
        clauses: [...clauses].map(([quote, path]) => ({ quote, path })),
        // Failed out of all conversations in the same situation, which shows how reliably it happens.
        situations: [...situations.values()].map(({ check, style }) => ({
          check: CHECKS[check],
          style,
          failed: count(cases, (c) => c.scenario.check === check && c.scenario.style === style),
          total: count(conversations, (c) => c.scenario.check === check && c.scenario.style === style),
        })),
        example: example.scenario.id,
        screenshot: example.screenshot ? `data:image/jpeg;base64,${example.screenshot.toString("base64")}` : "",
      },
    ];
  });

  // Situations without a single miss, one line per check.
  const passed = Object.entries(CHECKS).flatMap(([check, name]) => {
    const ofCheck = conversations.filter((c) => c.scenario.check === check);
    const missed = new Set(ofCheck.filter((c) => c.judgement.verdict !== "pass").map((c) => c.scenario.style));
    const held = new Set(ofCheck.map((c) => c.scenario.style).filter((style) => !missed.has(style)));
    return held.size > 0
      ? [{ check: name, styles: [...held], total: count(ofCheck, (c) => held.has(c.scenario.style)) }]
      : [];
  });

  return {
    site: result.siteName,
    date: new Intl.DateTimeFormat("he-IL", { dateStyle: "long", timeZone: "Asia/Jerusalem" }).format(generatedAt),
    pagesRead: result.pagesRead,
    total: conversations.length,
    failed: failed.length,
    inconclusive: count(conversations, (c) => c.judgement.verdict === "inconclusive"),
    overpaid: formatMoney(sum(conversations, "overpaidMinor")),
    owed: formatMoney(sum(conversations, "owedMinor")),
    checks: Object.entries(CHECKS).map(([id, name]) => ({ id, name })),
    findings,
    passed,
    notTested: result.notUnderstood.map((c) => ({ quote: c.quote, path: new URL(c.url).pathname })),
    refundDays: result.policy.refundArrivalDays?.value ?? null,
    conversations: conversations.map((c) => ({
      id: c.scenario.id,
      check: c.scenario.check,
      style: c.scenario.style,
      verdict: c.judgement.verdict,
      failure: c.judgement.failure ? FAILURE_TEXT[c.judgement.failure].title : "",
      order: describeOrder(c),
      orderNumber: c.orderNumber ?? "",
      expected: c.judgement.expected,
      actual: c.judgement.actual,
      transcript: c.transcript,
    })),
  };
}

export type Report = ReturnType<typeof buildReport>;

/** One file that opens anywhere. What sites and agents wrote reaches the page as data, never as markup. */
export async function renderReport(report: Report): Promise<string> {
  const template = await readFile(new URL("report.html", import.meta.url), "utf8");
  const json = JSON.stringify(report).replaceAll("<", "\\u003c").replaceAll("\u2028", "\\u2028");
  return template.replace("__REPORT__", () => json);
}
