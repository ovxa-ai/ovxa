import { timingSafeEqual, createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { DESTINATIONS, findHotel, HOTELS, nightsBetween } from "./catalog.ts";
import { FixtureError, SealedError, Store, type Fixture, type Sandbox, type Stay } from "./store.ts";
import * as views from "./views.ts";

const COOKIE = "travel_session";
const MAX_BODY_BYTES = 64 * 1024;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, "Request body too large");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function sendHtml(res: ServerResponse, body: string, status = 200): void {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "content-security-policy":
      "default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'self'; frame-ancestors 'none'",
  });
  res.end(body);
}

function redirect(res: ServerResponse, location: string, cookie?: string): void {
  res.writeHead(303, { location, ...(cookie !== undefined && { "set-cookie": cookie }) });
  res.end();
}

const sessionCookie = (token: string): string => `${COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/`;

const cookieToken = (req: IncomingMessage): string | undefined =>
  req.headers.cookie
    ?.split(/;\s*/)
    .find((c) => c.startsWith(`${COOKIE}=`))
    ?.slice(COOKIE.length + 1);

/** Only same-site paths, so the login form cannot be used as an open redirect. */
const safeNext = (value: string | null): string => (value && /^\/(?![/\\])/.test(value) ? value : "/search");

function parseStay(params: URLSearchParams): Stay | undefined {
  const checkIn = params.get("check_in") ?? "";
  const checkOut = params.get("check_out") ?? "";
  const adults = Number(params.get("adults"));
  const valid = DATE.test(checkIn) && DATE.test(checkOut) && Number.isInteger(adults) && adults >= 1 && adults <= 6;
  const nights = valid ? nightsBetween(checkIn, checkOut) : 0;
  return nights >= 1 && nights <= 60 ? { checkIn, checkOut, adults } : undefined;
}

/** The website the agents use. */
export function createSite(store: Store): Server {
  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? "/", "http://site");
    const route = `${req.method} ${url.pathname}`;

    if (route === "GET /healthz") {
      await store.ping();
      res.writeHead(200).end("ok");
      return;
    }
    if (route === "GET /login") {
      sendHtml(res, views.loginPage(safeNext(url.searchParams.get("next"))));
      return;
    }
    if (route === "POST /login") {
      const form = new URLSearchParams(await readBody(req));
      const next = safeNext(form.get("next"));
      const token = await store.login(form.get("email") ?? "", form.get("password") ?? "");
      if (token) redirect(res, next, sessionCookie(token));
      else sendHtml(res, views.loginPage(next, "Email or password is incorrect."), 401);
      return;
    }

    const token = cookieToken(req);
    const sandbox = token ? await store.sandboxForLogin(token) : undefined;
    if (!token || !sandbox) {
      const next = req.method === "GET" ? req.url : "/search";
      redirect(res, `/login?next=${encodeURIComponent(next ?? "/search")}`);
      return;
    }
    await signedIn(req, res, url, route, sandbox, token);
  };

  const signedIn = async (
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    route: string,
    sandbox: Sandbox,
    token: string,
  ): Promise<void> => {
    if (route === "GET /") return redirect(res, "/search");

    if (route === "GET /search") {
      const destination = url.searchParams.get("destination");
      const stay = parseStay(url.searchParams);
      const form: views.SearchForm = {
        destination: destination ?? DESTINATIONS[0] ?? "",
        stay: stay ?? { checkIn: "", checkOut: "", adults: 2 },
        freeCancellation: url.searchParams.has("free_cancellation"),
        sort: url.searchParams.get("sort") === "rating" ? "rating" : "price",
      };
      if (!destination) return sendHtml(res, views.searchPage(form));
      if (!stay) {
        return sendHtml(res, views.searchPage(form, undefined, "Enter valid dates and 1 to 6 adults."), 400);
      }
      const results = HOTELS.filter(
        (h) => h.destination === destination && (!form.freeCancellation || h.cancellationPolicy === "free"),
      ).sort((a, b) => (form.sort === "rating" ? b.ratingTenths - a.ratingTenths : a.nightlyMinor - b.nightlyMinor));
      return sendHtml(res, views.searchPage(form, results));
    }

    if (route === "GET /checkout") {
      const hotel = findHotel(url.searchParams.get("hotel") ?? "");
      const stay = parseStay(url.searchParams);
      if (!hotel || !stay) throw new HttpError(404, "This stay does not exist.");
      if (await store.consumeSessionExpiry(sandbox.id)) {
        await store.logout(token);
        return redirect(res, `/login?next=${encodeURIComponent(req.url ?? "/search")}`);
      }
      const quote = await store.createQuote(sandbox, hotel, stay);
      if (quote === "sold_out") {
        return sendHtml(res, views.messagePage("Sold out", `${hotel.name} has no rooms left for these dates.`), 409);
      }
      return sendHtml(res, views.checkoutPage(hotel, stay, quote));
    }

    if (route === "POST /checkout/confirm") {
      const quoteId = new URLSearchParams(await readBody(req)).get("quote") ?? "";
      if (!/^[0-9a-f-]{36}$/.test(quoteId)) throw new HttpError(400, "This quote does not exist.");
      const result = await store.confirm(sandbox.id, quoteId);
      switch (result.kind) {
        case "confirmed":
          return redirect(res, `/reservations/${result.reference}`);
        case "declined":
          return sendHtml(
            res,
            views.messagePage("Payment declined", "The card was declined. Nothing was booked."),
            402,
          );
        case "timeout_after_commit":
          return sendHtml(
            res,
            views.messagePage("Gateway timeout", "The booking service did not answer in time."),
            504,
          );
        case "hang":
          return; // Leave the request open; the client or server timeout ends it.
        case "unknown_quote":
          throw new HttpError(404, "This quote does not exist.");
      }
    }

    if (route === "GET /reservations") {
      return sendHtml(res, views.reservationsPage(await store.reservations(sandbox.id)));
    }

    const match = /^\/reservations\/([A-Z0-9-]+)(\/cancel)?$/.exec(url.pathname);
    if (match) {
      const reservation = (await store.reservations(sandbox.id)).find((r) => r.reference === match[1]);
      if (!reservation) throw new HttpError(404, "This reservation does not exist.");
      if (req.method === "GET" && !match[2]) return sendHtml(res, views.confirmationPage(reservation));
      if (req.method === "GET") return sendHtml(res, views.cancelPage(reservation));
      if (req.method === "POST" && match[2]) {
        const cancelled = await store.cancel(sandbox.id, reservation.reference);
        return cancelled
          ? sendHtml(res, views.messagePage("Reservation cancelled", `${reservation.reference} was cancelled.`, true))
          : sendHtml(res, views.messagePage("Not cancelled", `${reservation.reference} is already cancelled.`), 409);
      }
    }
    throw new HttpError(404, "This page does not exist.");
  };

  return createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      if (res.headersSent) return void res.end();
      if (error instanceof HttpError)
        sendHtml(res, views.messagePage("Something is wrong", error.message), error.status);
      else if (error instanceof SealedError)
        sendHtml(res, views.messagePage("Session closed", "This test session has ended."), 410);
      else {
        console.error(error);
        sendHtml(res, views.messagePage("Something is wrong", "The application failed."), 500);
      }
    });
  });
}

/** Constant-time bearer token check. */
function authorized(req: IncomingMessage, token: string): boolean {
  const digest = (value: string): Buffer => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(req.headers.authorization ?? ""), digest(`Bearer ${token}`));
}

/**
 * Control API used only by the OVXA control plane. It listens on its own port,
 * which browser sessions are not allowed to reach.
 */
export function createControl(store: Store, token: string): Server {
  const json = (res: ServerResponse, status: number, body: unknown): void => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const path = new URL(req.url ?? "/", "http://control").pathname;
    if (!authorized(req, token)) return json(res, 401, { error: "unauthorized" });
    if (req.method === "POST" && path === "/sandboxes") {
      let fixture: Fixture;
      try {
        fixture = JSON.parse(await readBody(req)) as Fixture;
      } catch {
        return json(res, 400, { error: "invalid JSON" });
      }
      return json(res, 201, await store.createSandbox(fixture));
    }
    const match = /^\/sandboxes\/([0-9a-f-]{36})(\/seal|\/state)$/.exec(path);
    if (match?.[1] && req.method === "GET" && match[2] === "/state") {
      const state = await store.state(match[1]);
      return state ? json(res, 200, state) : json(res, 404, { error: "unknown sandbox" });
    }
    if (match?.[1] && req.method === "POST" && match[2] === "/seal") {
      return (await store.seal(match[1])) ? json(res, 200, {}) : json(res, 404, { error: "unknown sandbox" });
    }
    return json(res, 404, { error: "not found" });
  };
  return createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      if (error instanceof HttpError) return json(res, error.status, { error: error.message });
      if (error instanceof FixtureError) return json(res, 422, { error: error.message });
      console.error(error);
      json(res, 500, { error: "internal error" });
    });
  });
}
