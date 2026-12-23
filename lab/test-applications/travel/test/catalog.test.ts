import { expect, test } from "vitest";
import { formatMoney, nightsBetween, priceStay } from "../src/catalog.ts";
import { html } from "../src/views.ts";

test("prices a stay with tax in whole cents", () => {
  expect(priceStay(7_900, 5)).toMatchObject({ subtotalMinor: 39_500, taxMinor: 3_950, totalMinor: 43_450 });
  expect(priceStay(5, 1).taxMinor).toBe(1); // half a cent rounds up
});

test("counts nights across a daylight saving change and rejects nonsense", () => {
  expect(nightsBetween("2027-03-27", "2027-03-29")).toBe(2);
  expect(nightsBetween("2027-02-30", "x")).toBeNaN();
});

test("formats money", () => expect(formatMoney(123_405)).toBe("$1,234.05"));

test("the template escapes everything except nested markup", () => {
  const nested = html`<b>${"<i>"}</b>`;
  expect(html`<p title="${`"><script>`}">${nested}${[nested]}${false}${3}</p>`.text).toBe(
    '<p title="&#34;&#62;&#60;script&#62;"><b>&#60;i&#62;</b><b>&#60;i&#62;</b>3</p>',
  );
});
