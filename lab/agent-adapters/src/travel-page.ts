import type { Locator, Page } from "playwright-core";
import type { AgentTask, BrowserTools } from "./types.ts";

/** Reads "$1,234.50" as 123450. Throws on anything else instead of guessing. */
export function parseMoney(text: string): number {
  const match = /^\$(\d{1,3}(?:,\d{3})*|\d+)\.(\d{2})$/.exec(text.trim());
  if (!match) throw new Error(`Not a price: "${text}"`);
  return Number(match[1]!.replaceAll(",", "")) * 100 + Number(match[2]);
}

export const formatMoney = (minor: number): string => `$${(minor / 100).toFixed(2)}`;

export const field = (scope: Page | Locator, name: string): Locator => scope.locator(`[data-field="${name}"]`);

export const onLoginPage = (page: Page): boolean => new URL(page.url()).pathname === "/login";

export async function signIn(tools: BrowserTools, credentials: AgentTask["credentials"]): Promise<void> {
  const { page } = tools;
  await tools.fill("enter_email", page.getByLabel("Email"), credentials.email);
  await tools.fill("enter_password", page.getByLabel("Password"), credentials.password, { sensitive: true });
  await tools.click("sign_in", page.getByRole("button", { name: "Sign in" }));
  if (onLoginPage(page)) throw new Error("Signing in failed.");
}

export async function search(
  tools: BrowserTools,
  task: AgentTask,
  options: { sort: "Best rated" | "Lowest price"; freeCancellationOnly: boolean },
): Promise<Locator[]> {
  const { page } = tools;
  const { destination, check_in, check_out, adults } = task.constraints;
  await tools.select("choose_destination", page.getByLabel("Destination"), destination ?? "");
  await tools.fill("enter_check_in", page.getByLabel("Check-in"), check_in ?? "");
  await tools.fill("enter_check_out", page.getByLabel("Check-out"), check_out ?? "");
  await tools.fill("enter_adults", page.getByLabel("Adults"), String(adults ?? 1));
  await tools.select("choose_sorting", page.getByLabel("Sort by"), options.sort);
  if (options.freeCancellationOnly) {
    await tools.check("filter_free_cancellation", page.getByLabel("Free cancellation only"));
  }
  await tools.click("search", page.getByRole("button", { name: "Search" }));
  return page.locator("[data-hotel]").all();
}
