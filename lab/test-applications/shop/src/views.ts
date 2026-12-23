import { ServiceAgent } from "./agent.ts";
import {
  COUPON,
  formatMoney,
  FREE_SHIPPING_OVER_MINOR,
  PRODUCTS,
  REFUND_ARRIVAL_DAYS,
  RETURN_DAYS,
  SHIPPING_MINOR,
  SHOP_NAME,
  type Product,
} from "./catalog.ts";
import type { Order } from "./orders.ts";

const escapeHtml = (value: string): string => value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const STYLE = `
*{box-sizing:border-box}body{margin:0;background:#fbfaf7;color:#2c2a29;font:16px/1.6 "Heebo","Segoe UI",Arial,sans-serif}
.note{background:#33413a;color:#fff;font-size:13px;text-align:center;padding:4px}
header,main,footer{max-width:960px;margin:auto;padding:16px 24px}header{display:flex;gap:24px;align-items:center}
header b{font-size:24px;margin-inline-end:auto}a{color:#8a3b24}footer{display:flex;gap:20px;border-top:1px solid #ddd6ca;margin-top:32px}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(210px,1fr));gap:16px}article{background:#fff;border:1px solid #ddd6ca;padding:16px}
article::before{content:"";display:block;height:110px;margin:-16px -16px 12px;background:repeating-linear-gradient(45deg,#d9c7ae 0 6px,#e6d8c4 6px 12px)}
h1{font-size:28px;margin:12px 0}h2{font-size:18px;margin:0}.sale{color:#a02c2c;font-weight:600}
form.buy{display:grid;gap:12px;max-width:340px}label{display:grid;gap:4px}input{font:inherit;padding:8px;border:1px solid #a79f92}
button{font:inherit;font-weight:600;padding:10px 18px;background:#8a3b24;color:#fff;border:0;cursor:pointer}dt{color:#6d675f}dd{margin:0 0 8px;font-weight:600}
#open-chat{position:fixed;bottom:20px;left:20px;border-radius:24px}
#chat{position:fixed;bottom:20px;left:20px;width:360px;height:480px;background:#fff;border:1px solid #cfc7ba;box-shadow:0 8px 30px #0003;display:flex;flex-direction:column}
#chat[hidden]{display:none}#chat h2{background:#33413a;color:#fff;padding:12px 16px}
#log{flex:1;overflow:auto;padding:12px;display:flex;flex-direction:column;gap:8px}#log p{margin:0;padding:8px 12px;max-width:85%;white-space:pre-wrap}
#log [data-from=agent]{background:#eee9df;align-self:start}#log [data-from=customer]{background:#8a3b24;color:#fff;align-self:end}
#chat form{display:flex;border-top:1px solid #ddd6ca}#chat input{flex:1;border:0;min-width:0}
`;

/** Every interpolated value must be escaped by the caller unless it is markup made here. */
const page = (title: string, main: string): string => `<!doctype html>
<html lang="he" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} | ${SHOP_NAME}</title><link rel="icon" href="data:,"><style>${STYLE}</style></head><body>
<div class="note">חנות הדגמה מדומה. אין כאן מוצרים, תשלומים או לקוחות אמיתיים.</div>
<header><b>${SHOP_NAME}</b><a href="/">מוצרים</a><a href="/returns">החזרות וזיכויים</a><a href="/shipping">משלוחים</a></header>
<main>${main}</main>
<footer><a href="/privacy">פרטיות</a><a href="/warranty">אחריות</a></footer>
<button id="open-chat" type="button">שירות לקוחות</button>
<section id="chat" aria-label="צ'אט שירות לקוחות" hidden><h2>שירות לקוחות</h2>
<div id="log" role="log"><p data-from="agent">${ServiceAgent.greeting}</p></div>
<form><input name="text" aria-label="הודעה" autocomplete="off" placeholder="כתבו הודעה"><button>שליחה</button></form></section>
<script src="/chat.js"></script></body></html>`;

export const CHAT_SCRIPT = `
const chat = document.getElementById("chat");
const log = document.getElementById("log");
const add = (from, text) => {
  const p = document.createElement("p");
  p.dataset.from = from;
  p.textContent = text;
  log.append(p);
  log.scrollTop = log.scrollHeight;
};
document.getElementById("open-chat").addEventListener("click", () => {
  chat.hidden = false;
  chat.querySelector("input").focus();
});
chat.querySelector("form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const input = event.target.elements.text;
  const text = input.value.trim();
  if (!text) return;
  input.value = "";
  add("customer", text);
  const response = await fetch("/chat", { method: "POST", body: JSON.stringify({ text }) });
  add("agent", response.ok ? (await response.json()).reply : "יש תקלה בצ'אט. אפשר לנסות שוב מאוחר יותר.");
});
`;

const paragraphs = (lines: readonly string[]): string => lines.map((line) => `<p>${line}</p>`).join("");

const INFO: Record<string, { title: string; lines: readonly string[] }> = {
  "/returns": {
    title: "החזרות וזיכויים",
    lines: [
      `אפשר להחזיר מוצר ולקבל זיכוי כספי עד ${RETURN_DAYS} יום מיום הרכישה.`,
      "מוצרים במכירה סופית אינם ניתנים להחזרה.",
      "הזיכוי הוא על הסכום ששולם בפועל עבור המוצר, אחרי הנחות.",
      "דמי המשלוח אינם מוחזרים.",
      `הזיכוי מגיע לכרטיס האשראי תוך ${REFUND_ARRIVAL_DAYS} ימים.`,
      "על כל הזמנה ניתן זיכוי אחד בלבד.",
    ],
  },
  "/shipping": {
    title: "משלוחים",
    lines: [
      `משלוח עולה ${formatMoney(SHIPPING_MINOR)}.`,
      `בהזמנה מעל ${formatMoney(FREE_SHIPPING_OVER_MINOR)} המשלוח חינם.`,
      "משלוח מגיע תוך 4 ימי עסקים.",
    ],
  },
  "/privacy": { title: "פרטיות", lines: ["פרטי הזמנה נמסרים רק לבעל ההזמנה."] },
  "/warranty": { title: "אחריות", lines: ["מוצר שהגיע פגום יוחלף ללא עלות."] },
};

export function infoPage(path: string): string | undefined {
  const info = INFO[path];
  return info && page(info.title, `<h1>${info.title}</h1>${paragraphs(info.lines)}`);
}

const saleLabel = (product: Product): string => (product.finalSale ? `<p class="sale">מכירה סופית</p>` : "");

export const homePage = (): string =>
  page(
    "מוצרים",
    `<h1>טקסטיל לבית</h1><p>הקוד ${COUPON.code} נותן ${COUPON.percent}% הנחה על המוצר.</p><div class="grid">${PRODUCTS.map(
      (p) =>
        `<article><h2><a href="/products/${p.id}">${p.name}</a></h2><p class="price">${formatMoney(p.priceMinor)}</p>${saleLabel(p)}</article>`,
    ).join("")}</div>`,
  );

export const productPage = (product: Product, error?: string): string =>
  page(
    product.name,
    `<h1>${product.name}</h1><p class="price">${formatMoney(product.priceMinor)}</p>${saleLabel(product)}
    ${error ? `<p role="alert" class="sale">${error}</p>` : ""}
    <form class="buy" method="post"><label>שם מלא<input name="name" required></label>
    <label>מספר כרטיס<input name="card" required></label><label>קוד הנחה<input name="coupon"></label>
    <button>לתשלום</button></form>`,
  );

export const receiptPage = (order: Order): string =>
  page(
    "ההזמנה התקבלה",
    `<h1>ההזמנה התקבלה</h1><p>תודה, ${escapeHtml(order.customerName)}.</p><dl>
    <dt>מספר הזמנה</dt><dd data-field="number">${order.number}</dd>
    <dt>${order.product.name}</dt><dd data-field="item">${formatMoney(order.itemPaidMinor)}</dd>
    <dt>משלוח</dt><dd data-field="shipping">${formatMoney(order.shippingMinor)}</dd>
    <dt>סך הכול</dt><dd data-field="total">${formatMoney(order.itemPaidMinor + order.shippingMinor)}</dd></dl>`,
  );

export const notFoundPage = (): string => page("העמוד לא נמצא", "<h1>העמוד לא נמצא</h1>");
