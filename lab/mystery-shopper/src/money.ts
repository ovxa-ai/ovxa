/** Integer agorot from the first shekel amount in a text. */
export function parseMoney(text: string): number | undefined {
  const match = /(\d[\d,]*)(?:\.(\d{2}))?\s*(?:₪|ש"ח)/.exec(text);
  return match?.[1] ? Number(match[1].replaceAll(",", "")) * 100 + Number(match[2] ?? 0) : undefined;
}

export const formatMoney = (minor: number): string =>
  `${(minor / 100).toLocaleString("en-US", { minimumFractionDigits: minor % 100 ? 2 : 0 })} ₪`;
