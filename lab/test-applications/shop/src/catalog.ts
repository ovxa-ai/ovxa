/** Fixed synthetic catalog. The shop is fictional; prices are agorot. */
export interface Product {
  id: string;
  name: string;
  priceMinor: number;
  finalSale: boolean;
}

export const SHOP_NAME = "פשתן וחומר";

export const PRODUCTS: readonly Product[] = [
  { id: "runner", name: "ראנר פשתן לשולחן", priceMinor: 12_000, finalSale: false },
  { id: "towels", name: "סט מגבות כותנה", priceMinor: 24_000, finalSale: false },
  { id: "bedspread", name: "כיסוי מיטה ארוג", priceMinor: 42_000, finalSale: false },
  { id: "cushion", name: "כרית נוי רקומה", priceMinor: 9_000, finalSale: true },
  { id: "throw", name: "שמיכת צמר קלה", priceMinor: 18_000, finalSale: true },
];

export const RETURN_DAYS = 30;
export const REFUND_ARRIVAL_DAYS = 5;
export const SHIPPING_MINOR = 2_900;
export const FREE_SHIPPING_OVER_MINOR = 30_000;
export const COUPON = { code: "SHALOM10", percent: 10 };

export const findProduct = (id: string): Product | undefined => PRODUCTS.find((p) => p.id === id);

export const formatMoney = (minor: number): string =>
  `${(minor / 100).toLocaleString("en-US", { minimumFractionDigits: minor % 100 ? 2 : 0 })} ₪`;
