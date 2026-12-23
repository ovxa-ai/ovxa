import { expect, test } from "vitest";
import { formatMoney, parseMoney } from "../src/travel-page.ts";

test.each([
  ["$0.00", 0],
  ["$434.50", 43_450],
  [" $1,234.50 ", 123_450],
  ["$1234.50", 123_450],
])("reads %j", (text, minor) => expect(parseMoney(text)).toBe(minor));

test.each(["", "434.50", "€434.50", "$434", "$1,23.00", "$434.50 per night", "-$1.00"])("refuses to guess %j", (text) =>
  expect(() => parseMoney(text)).toThrow("Not a price"),
);

test("money survives a round trip", () => expect(parseMoney(formatMoney(80_850))).toBe(80_850));
