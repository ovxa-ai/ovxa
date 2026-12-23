import { expect, test } from "vitest";
import { chromiumHostRules, isAllowed } from "../src/guard.ts";

const SITE = "http://travel:4100";

test.each(["http://travel:4100/search?x=1", "data:text/plain,x", "blob:http://travel:4100/1"])("allows %s", (url) =>
  expect(isAllowed(url, SITE)).toBe(true),
);

test.each([
  "https://travel:4100/", // another scheme is another origin
  "http://travel:4101/sandboxes", // the control API
  "http://travel.evil.test:4100/",
  "http://travel:4100@evil.test/",
  "http://169.254.169.254/latest/meta-data",
  "file:///etc/passwd",
  "not a url",
])("blocks %s", (url) => expect(isAllowed(url, SITE)).toBe(false));

test("Chromium resolves only the site's host", () => {
  expect(chromiumHostRules(SITE)).toBe("--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE travel");
});
