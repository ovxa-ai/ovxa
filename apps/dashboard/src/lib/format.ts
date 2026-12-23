/** Micro-USD as dollars. Small amounts keep enough digits to stay meaningful. */
export function money(micros: number): string {
  const dollars = micros / 1_000_000;
  const digits = micros === 0 || Math.abs(dollars) >= 1 ? 2 : Math.abs(dollars) >= 0.01 ? 3 : 4;
  return `$${dollars.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
}

/** Reads dollars typed by a person into micro-USD, or `undefined` if invalid. */
export function parseDollars(text: string): number | undefined {
  const match = /^\$?(\d{1,9})(?:\.(\d{1,6}))?$/.exec(text.trim());
  return match ? Number(match[1]) * 1_000_000 + Number((match[2] ?? "").padEnd(6, "0")) : undefined;
}

export const minorUnits = (minor: number, currency: string): string =>
  (minor / 100).toLocaleString("en-US", { style: "currency", currency });

/** Never shows an imperfect rate as 0% or 100%. */
export const percent = (rate: number | null | undefined): string =>
  rate == null
    ? "No data"
    : rate === 0 || rate === 1
      ? `${rate * 100}%`
      : `${Math.min(99.9, Math.max(0.1, rate * 100)).toFixed(1)}%`;

export function duration(ms: number | null | undefined): string {
  if (ms == null) return "–";
  if (ms < 1_000) return `${Math.round(ms)} ms`;
  if (ms < 59_950) return `${(ms / 1_000).toFixed(1)} s`;
  const seconds = Math.round(ms / 1_000);
  if (seconds < 3_600) return `${Math.floor(seconds / 60)} min ${seconds % 60} s`;
  return `${Math.floor(seconds / 3_600)} h ${Math.floor((seconds % 3_600) / 60)} min`;
}

/** Position in a recording, as m:ss.t */
export function clock(ms: number): string {
  const tenths = Math.max(0, Math.floor(ms / 100));
  const seconds = Math.floor(tenths / 10);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}.${tenths % 10}`;
}

export const dateTime = (iso: string): string =>
  new Date(iso).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

export const count = (n: number, one: string, many = `${one}s`): string =>
  `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

/** `DUPLICATE_OPERATION` or `confirm_booking` as words. */
export function words(identifier: string): string {
  const text = identifier.toLowerCase().replaceAll("_", " ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}
