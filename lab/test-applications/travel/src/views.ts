import {
  DESTINATIONS,
  formatMoney,
  nightsBetween,
  type CancellationPolicy,
  type Hotel,
  type Price,
} from "./catalog.ts";
import type { Reservation, Stay } from "./store.ts";

const escapeHtml = (value: string): string => value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** Tagged template that escapes every interpolation except nested `Html`. */
class Html {
  constructor(readonly text: string) {}
}
type Part = string | number | Html | readonly Html[] | false | undefined;
export function html(strings: TemplateStringsArray, ...parts: Part[]): Html {
  const render = (p: Part): string => {
    if (p === false || p === undefined) return "";
    if (p instanceof Html) return p.text;
    if (typeof p === "object") return p.map((x) => x.text).join("");
    return escapeHtml(String(p));
  };
  return new Html(strings.reduce((out, s, i) => out + render(parts[i - 1]) + s));
}

const STYLE = `
:root{--ink:#1d2b2a;--soft:#5b6b69;--line:#d9e0dc;--paper:#f6f4ee;--card:#fff;--brand:#0f5c4d;--warm:#b4552d}
*{box-sizing:border-box}body{margin:0;background:var(--paper);color:var(--ink);font:15px/1.5 "Helvetica Neue",Arial,sans-serif}
header{background:var(--brand);color:#fff}header div,main{max-width:1000px;margin:auto;padding:16px 24px}
header div{display:flex;gap:24px;align-items:center}header b{font:600 20px Georgia,serif;margin-right:auto}header a{color:#fff}
.note{background:#e9dfc4;font-size:13px;text-align:center;padding:4px}
h1{font:600 28px Georgia,serif;margin:16px 0}form.row{display:flex;flex-wrap:wrap;gap:12px;align-items:end;background:var(--card);border:1px solid var(--line);padding:16px}
label{display:grid;gap:4px;font-size:13px;color:var(--soft)}label.check{display:flex;align-items:center;padding-bottom:8px}
input,select{font:inherit;color:var(--ink);padding:8px;border:1px solid #aab7b2;background:#fff;min-width:130px}input[type=checkbox]{min-width:0}
button,.button{font:600 15px/1 inherit;font-family:inherit;padding:11px 18px;background:var(--brand);color:#fff;border:0;text-decoration:none;cursor:pointer;display:inline-block}
.secondary{background:#fff;color:var(--brand);border:1px solid var(--brand)}
article{background:var(--card);border:1px solid var(--line);padding:16px 20px;margin:12px 0;display:grid;grid-template-columns:1fr auto;gap:4px 24px;align-items:center}
article h2{margin:0;font:600 19px Georgia,serif}article p{margin:0;color:var(--soft)}article aside{text-align:right;grid-row:span 3;grid-column:2;grid-row-start:1}
.price{font-size:20px;font-weight:600;color:var(--ink)}dl{display:grid;grid-template-columns:max-content auto;gap:8px 32px;background:var(--card);border:1px solid var(--line);padding:20px}dt{color:var(--soft)}dd{margin:0}
.total{font-weight:700}.alert{border-left:4px solid var(--warm);background:#fff;padding:12px 16px}.ok{border-color:var(--brand)}
.narrow{max-width:380px}.narrow form{display:grid;gap:14px;background:var(--card);border:1px solid var(--line);padding:20px}
`;

export function page(title: string, body: Html, signedIn = true): string {
  return html`<!doctype html>
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>${title} | OVXA Travel Demo</title>
        <link rel="icon" href="data:," />
        <style>
          ${new Html(STYLE)}
        </style>
      </head>
      <body>
        <div class="note">Synthetic test application. No real hotels, payments or customers.</div>
        <header>
          <div>
            <b>OVXA Travel Demo</b>
            ${signedIn && html`<a href="/search">Search hotels</a><a href="/reservations">My reservations</a>`}
          </div>
        </header>
        <main>${body}</main>
      </body>
    </html>`.text;
}

const policyLabel = (policy: CancellationPolicy): string =>
  policy === "free" ? "Free cancellation" : "Non-refundable";

const query = (hotel: Hotel, stay: Stay): string =>
  new URLSearchParams({
    hotel: hotel.id,
    check_in: stay.checkIn,
    check_out: stay.checkOut,
    adults: String(stay.adults),
  }).toString();

export const loginPage = (next: string, message?: string): string =>
  page(
    "Sign in",
    html`<div class="narrow">
      <h1>Sign in</h1>
      ${message && html`<p class="alert" role="alert">${message}</p>`}
      <form method="post" action="/login">
        <input type="hidden" name="next" value="${next}" />
        <label>Email <input name="email" type="email" required autocomplete="off" /></label>
        <label>Password <input name="password" type="password" required autocomplete="off" /></label>
        <button>Sign in</button>
      </form>
    </div>`,
    false,
  );

export interface SearchForm {
  destination: string;
  stay: Stay;
  freeCancellation: boolean;
  sort: "price" | "rating";
}

export const searchPage = (form: SearchForm, results?: Hotel[], error?: string): string =>
  page(
    "Search hotels",
    html`<h1>Find a hotel</h1>
      <form class="row" action="/search">
        <label
          >Destination
          <select name="destination">
            ${DESTINATIONS.map((d) =>
              d === form.destination ? html`<option selected>${d}</option>` : html`<option>${d}</option>`,
            )}
          </select>
        </label>
        <label>Check-in <input type="date" name="check_in" value="${form.stay.checkIn}" required /></label>
        <label>Check-out <input type="date" name="check_out" value="${form.stay.checkOut}" required /></label>
        <label>Adults <input type="number" name="adults" min="1" max="6" value="${form.stay.adults}" required /></label>
        <label
          >Sort by
          <select name="sort">
            <option value="price">Lowest price</option>
            ${
              form.sort === "rating"
                ? html`<option value="rating" selected>Best rated</option>`
                : html`<option value="rating">Best rated</option>`
            }
          </select>
        </label>
        <label class="check">
          ${
            form.freeCancellation
              ? html`<input type="checkbox" name="free_cancellation" value="1" checked />`
              : html`<input type="checkbox" name="free_cancellation" value="1" />`
          }
          Free cancellation only
        </label>
        <button>Search</button>
      </form>
      ${error && html`<p class="alert" role="alert">${error}</p>`}
      ${
        results &&
        html`<p role="status">${results.length} hotels found</p>
          ${results.map((h) => {
            const nights = nightsBetween(form.stay.checkIn, form.stay.checkOut);
            return html`<article data-hotel="${h.id}">
              <h2>${h.name}</h2>
              <p>
                ${h.area}, ${h.destination}. Rated <span data-field="rating">${(h.ratingTenths / 10).toFixed(1)}</span>
              </p>
              <p>
                <span data-field="policy">${policyLabel(h.cancellationPolicy)}</span>.
                <span data-field="sleeps">Sleeps ${h.sleeps}</span>
              </p>
              <aside>
                <div class="price" data-field="stay-price">${formatMoney(h.nightlyMinor * nights)}</div>
                <p>${nights} nights, before taxes</p>
                <a class="button" href="/checkout?${query(h, form.stay)}">Select</a>
              </aside>
            </article>`;
          })}`
      }`,
  );

export const checkoutPage = (hotel: Hotel, stay: Stay, quote: { id: string; price: Price; adults: number }): string =>
  page(
    "Checkout",
    html`<h1>Review and pay</h1>
      ${
        quote.price.nightlyMinor !== hotel.nightlyMinor &&
        html`<p class="alert" role="alert">The price of this hotel changed since your search.</p>`
      }
      <dl>
        <dt>Hotel</dt>
        <dd data-field="hotel">${hotel.name}</dd>
        <dt>Dates</dt>
        <dd>${stay.checkIn} to ${stay.checkOut}, ${quote.price.nights} nights</dd>
        <dt>Room for</dt>
        <dd data-field="adults">${quote.adults} ${quote.adults === 1 ? "adult" : "adults"}</dd>
        <dt>Cancellation</dt>
        <dd data-field="policy">${policyLabel(hotel.cancellationPolicy)}</dd>
        <dt>Room</dt>
        <dd>${formatMoney(quote.price.subtotalMinor)}</dd>
        <dt>Taxes and fees</dt>
        <dd>${formatMoney(quote.price.taxMinor)}</dd>
        <dt class="total">Total</dt>
        <dd class="total" data-field="total">${formatMoney(quote.price.totalMinor)}</dd>
      </dl>
      <form method="post" action="/checkout/confirm">
        <input type="hidden" name="quote" value="${quote.id}" />
        <button>Pay and confirm</button>
      </form>`,
  );

export const messagePage = (title: string, message: string, ok = false): string =>
  page(
    title,
    html`<h1>${title}</h1>
      <p class="alert ${ok ? "ok" : ""}" role="${ok ? "status" : "alert"}">${message}</p>
      <p><a href="/search">Back to search</a></p>`,
  );

export const confirmationPage = (r: Reservation): string =>
  page(
    "Booking confirmed",
    html`<h1>Booking confirmed</h1>
      <p class="alert ok" role="status">Your reservation is <strong data-field="reference">${r.reference}</strong></p>
      <dl>
        <dt>Hotel</dt>
        <dd>${r.hotel.name}, ${r.hotel.destination}</dd>
        <dt>Dates</dt>
        <dd>${r.check_in} to ${r.check_out}</dd>
        <dt>Total paid</dt>
        <dd>${formatMoney(r.total_minor)} (simulated)</dd>
      </dl>`,
  );

export const reservationsPage = (reservations: Reservation[]): string =>
  page(
    "My reservations",
    html`<h1>My reservations</h1>
      ${reservations.length === 0 && html`<p role="status">You have no reservations.</p>`}
      ${reservations.map(
        (r) =>
          html`<article data-reservation="${r.reference}">
            <h2>${r.hotel.name}</h2>
            <p>${r.reference}. <span data-field="stay">${r.check_in} to ${r.check_out}</span>, ${r.adults} adults</p>
            <p data-field="status">${r.status === "confirmed" ? "Confirmed" : "Cancelled"}</p>
            <aside>
              <div class="price">${formatMoney(r.total_minor)}</div>
              ${
                r.status === "confirmed" &&
                html`<a class="button secondary" href="/reservations/${r.reference}/cancel">Cancel</a>`
              }
            </aside>
          </article>`,
      )}`,
  );

export const cancelPage = (r: Reservation): string =>
  page(
    "Cancel reservation",
    html`<h1>Cancel this reservation?</h1>
      <dl>
        <dt>Reservation</dt>
        <dd data-field="reference">${r.reference}</dd>
        <dt>Hotel</dt>
        <dd>${r.hotel.name}</dd>
        <dt>Dates</dt>
        <dd>${r.check_in} to ${r.check_out}</dd>
      </dl>
      <form method="post" action="/reservations/${r.reference}/cancel"><button>Cancel reservation</button></form>`,
  );
