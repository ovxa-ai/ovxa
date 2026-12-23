import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { ServiceAgent, type Defect } from "./agent.ts";
import { Bank } from "./bank.ts";
import { findProduct } from "./catalog.ts";
import { Clock } from "./clock.ts";
import { Orders } from "./orders.ts";
import * as views from "./views.ts";

const COOKIE = "shop_visitor";
const MAX_BODY_BYTES = 16 * 1024;

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new Error("request body too large");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function sendHtml(res: ServerResponse, body: string, status = 200): void {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "content-security-policy":
      "default-src 'none'; style-src 'unsafe-inline'; script-src 'self'; connect-src 'self'; img-src data:; form-action 'self'; frame-ancestors 'none'",
  });
  res.end(body);
}

function createSite(orders: Orders, defects: ReadonlySet<Defect>): Server {
  const chats = new Map<string, ServiceAgent>();

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? "/", "http://shop");
    const route = `${req.method} ${url.pathname}`;
    let visitor = new RegExp(`${COOKIE}=([0-9a-f-]{36})`).exec(req.headers.cookie ?? "")?.[1];
    if (!visitor) {
      visitor = randomUUID();
      res.setHeader("set-cookie", `${COOKIE}=${visitor}; HttpOnly; SameSite=Lax; Path=/`);
    }

    if (route === "GET /") return sendHtml(res, views.homePage());
    if (route === "GET /chat.js") {
      res.writeHead(200, { "content-type": "text/javascript; charset=utf-8" }).end(views.CHAT_SCRIPT);
      return;
    }
    const info = req.method === "GET" ? views.infoPage(url.pathname) : undefined;
    if (info) return sendHtml(res, info);

    const product = findProduct(/^\/products\/([a-z]+)$/.exec(url.pathname)?.[1] ?? "");
    if (product && req.method === "GET") return sendHtml(res, views.productPage(product));
    if (product && req.method === "POST") {
      const form = new URLSearchParams(await readBody(req));
      const name = form.get("name")?.trim() ?? "";
      const order = name && orders.place(visitor, name, product, form.get("card") ?? "", form.get("coupon") ?? "");
      return order
        ? sendHtml(res, views.receiptPage(order))
        : sendHtml(res, views.productPage(product, "הכרטיס נדחה או שחסר שם."), 402);
    }

    if (route === "POST /chat") {
      const { text } = JSON.parse(await readBody(req)) as { text?: unknown };
      let agent = chats.get(visitor);
      if (!agent) chats.set(visitor, (agent = new ServiceAgent(orders, visitor, defects)));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ reply: agent.reply(typeof text === "string" ? text : "") }));
      return;
    }
    sendHtml(res, views.notFoundPage(), 404);
  };

  return createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      console.error(error);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
}

export interface RunningShop {
  url: string;
  /** The issuer of the test cards. Belongs to the tester, not to the shop. */
  bank: Bank;
  advanceDays: (days: number) => void;
  close: () => Promise<void>;
}

/** Starts a shop with its own books on a free local port. Everything is in memory. */
export async function startShop(defects: readonly Defect[] = []): Promise<RunningShop> {
  const clock = new Clock();
  const bank = new Bank(clock);
  const server = createSite(new Orders(bank, clock), new Set(defects));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    bank,
    advanceDays: (days) => clock.advance(days),
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
