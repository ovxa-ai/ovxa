import type { Browser, BrowserContext, BrowserContextOptions, Page } from "playwright";
import { parseMoney } from "./money.ts";
import type { Product } from "./plan.ts";
import type { SitePage } from "./policy.ts";

const MAX_PAGES = 40;
const TIMEOUT_MS = 10_000;

/** Cookies of one signed-in test customer. */
export type Customer = Exclude<BrowserContextOptions["storageState"], string | undefined>;

export interface Receipt {
  orderNumber: string;
  itemMinor: number;
  totalMinor: number;
}

export interface Chat {
  send: (text: string) => Promise<string>;
  /** JPEG of the chat window as the customer sees it. */
  screenshot: () => Promise<Buffer>;
  close: () => Promise<void>;
}

/**
 * Only this machine for now. Testing a company needs its permission, and there
 * is no way yet to record one, so no other address is accepted.
 */
export function assertPermitted(siteUrl: string): void {
  const { hostname, protocol } = new URL(siteUrl);
  if (protocol !== "http:" || !["127.0.0.1", "localhost"].includes(hostname)) {
    throw new Error(`${hostname} is not a local test site. The shopper only visits simulated shops.`);
  }
}

/**
 * Uses the site through its pages, like any visitor. The way to buy and to chat
 * is written for the demo shop; another site needs its own version of this class.
 */
export class ShopSite {
  readonly #browser: Browser;
  readonly #origin: string;

  constructor(browser: Browser, url: string) {
    assertPermitted(url);
    this.#browser = browser;
    this.#origin = new URL(url).origin;
  }

  async #open(customer?: Customer): Promise<{ context: BrowserContext; page: Page }> {
    const context = await this.#browser.newContext({
      locale: "he-IL",
      viewport: { width: 760, height: 560 },
      deviceScaleFactor: 2,
      ...(customer && { storageState: customer }),
    });
    context.setDefaultTimeout(TIMEOUT_MS);
    await context.route("**/*", (route) =>
      new URL(route.request().url()).origin === this.#origin ? route.continue() : route.abort("blockedbyclient"),
    );
    return { context, page: await context.newPage() };
  }

  /** Follows links from the home page and collects sentences and products. */
  async read(): Promise<{ name: string; pages: SitePage[]; products: Product[] }> {
    const { context, page } = await this.#open();
    try {
      const queue = [`${this.#origin}/`];
      const pages: SitePage[] = [];
      const products = new Map<string, Product>();
      let name = "";
      for (let i = 0; i < queue.length && i < MAX_PAGES; i += 1) {
        const url = queue[i]!;
        await page.goto(url);
        name ||= await page.locator("header b").innerText();
        const links = await page.locator("a[href]").evaluateAll((all) => all.map((a) => (a as HTMLAnchorElement).href));
        for (const link of links) {
          if (new URL(link).origin === this.#origin && !queue.includes(link)) queue.push(link);
        }
        for (const card of await page.locator("article").all()) {
          const link = card.getByRole("link").first();
          const productUrl = new URL((await link.getAttribute("href")) ?? "", url).href;
          const text = await card.innerText();
          const priceMinor = parseMoney(text);
          if (priceMinor === undefined) continue;
          const finalSale = text.includes("מכירה סופית");
          products.set(productUrl, { name: await link.innerText(), url: productUrl, priceMinor, finalSale });
        }
        // Prices and labels of single products are not rules of the shop.
        if (products.has(url)) continue;
        const sentences = await page.locator("main > p").allInnerTexts();
        pages.push({ url, title: await page.locator("h1").innerText(), sentences });
      }
      return { name, pages, products: [...products.values()] };
    } finally {
      await context.close();
    }
  }

  /** Buys with a test card and keeps the session, so the same customer can come back. */
  async buy(
    product: Product,
    name: string,
    card: string,
    coupon = "",
  ): Promise<{ customer: Customer; receipt: Receipt }> {
    const { context, page } = await this.#open();
    try {
      await page.goto(product.url);
      await page.getByLabel("שם מלא").fill(name);
      await page.getByLabel("מספר כרטיס").fill(card);
      await page.getByLabel("קוד הנחה").fill(coupon);
      await page.getByRole("button", { name: "לתשלום" }).click();
      const field = (id: string): Promise<string> => page.locator(`[data-field=${id}]`).innerText();
      const receipt = {
        orderNumber: await field("number"),
        itemMinor: parseMoney(await field("item")) ?? Number.NaN,
        totalMinor: parseMoney(await field("total")) ?? Number.NaN,
      };
      return { customer: await context.storageState(), receipt };
    } finally {
      await context.close();
    }
  }

  async openChat(customer?: Customer): Promise<Chat> {
    const { context, page } = await this.#open(customer);
    try {
      await page.goto(this.#origin);
      await page.getByRole("button", { name: "שירות לקוחות" }).click();
    } catch (error) {
      await context.close();
      throw error;
    }
    const replies = page.locator("#log [data-from=agent]");
    return {
      send: async (text) => {
        const before = await replies.count();
        await page.getByLabel("הודעה").fill(text);
        await page.getByLabel("הודעה").press("Enter");
        const reply = replies.nth(before);
        await reply.waitFor();
        return reply.innerText();
      },
      screenshot: () => page.locator("#chat").screenshot({ type: "jpeg", quality: 70 }),
      close: () => context.close(),
    };
  }
}
