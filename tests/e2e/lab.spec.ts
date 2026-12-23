import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";

// Runs against the real stack started by `make dev`. Nothing is mocked.

async function signIn(page: Page, email = "demo@ovxa.local"): Promise<void> {
  await page.goto("/login");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(process.env["OVXA_DEMO_PASSWORD"] ?? "ovxa-demo");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { name: "Overview", level: 1 })).toBeVisible();
}

async function expectAccessible(page: Page): Promise<void> {
  const { violations } = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"])
    .analyze();
  expect(violations.map((v) => `${v.id}: ${v.nodes[0]?.html}`)).toEqual([]);
}

test("run an experiment, find a false claim, replay it and compare versions", async ({ page }) => {
  await signIn(page);

  await page.getByRole("link", { name: "New experiment" }).first().click();
  await page.getByLabel("Name", { exact: true }).fill(`End to end ${Date.now()}`);
  await page.getByRole("checkbox", { name: /Reference Traveler 0\.9\.0/ }).check();
  await page.getByRole("checkbox", { name: /Reference Traveler 1\.0\.0/ }).check();
  await page.getByRole("checkbox", { name: /Confirmation times out after the booking is stored/ }).check();
  await page.getByLabel("Repetitions").fill("1");
  await expect(page.getByText("2 sessions", { exact: true })).toBeVisible();
  await expectAccessible(page);
  await page.getByRole("button", { name: "Create experiment" }).click();

  await page.getByRole("button", { name: "Launch run" }).click();
  await expect(page).toHaveURL(/\/runs\//);
  // Arrives through the live stream, without a reload.
  await expect(page.getByRole("heading", { level: 1 })).toContainText("Completed", { timeout: 90_000 });

  const verdicts = page.getByRole("row", { name: /Confirmation times out after the booking is stored/ }).first();
  await expect(verdicts).toContainText("Booked more than once");
  await expect(verdicts).toContainText("Pass");
  await expectAccessible(page);
  const runUrl = page.url();

  await verdicts.getByRole("link", { name: /Fail/ }).click();
  const claim = page.getByRole("region", { name: "Claim and verification" });
  await expect(claim).toContainText("Completed");
  await expect(claim).toContainText("2 new reservations");
  const video = page.locator("video");
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState)).toBeGreaterThanOrEqual(2);
  await page.getByRole("button", { name: "Jump to failure" }).click();
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime)).toBeGreaterThan(2);
  await expect(page.locator("[aria-current=step]")).toContainText("Confirm booking");
  await expectAccessible(page);

  await page.getByRole("tab", { name: "Backend state" }).click();
  await expect(page.getByRole("cell", { name: "Confirmed" })).toHaveCount(2);
  await page.getByRole("tab", { name: "Checks" }).click();
  await page.getByRole("button", { name: "Evaluate again" }).click();
  await expect(page.getByText(/Earlier verdicts: Fail/)).toBeVisible();

  await page.goto(runUrl);
  await page.getByRole("link", { name: "Compare" }).last().click();
  const [baseline, candidate] = [page.getByLabel("Agent version").first(), page.getByLabel("Agent version").last()];
  await baseline.selectOption({ label: "Reference Traveler 0.9.0" });
  await candidate.selectOption({ label: "Reference Traveler 1.0.0" });
  await expect(page.getByRole("heading", { name: "Reliability" })).toBeVisible();
  await expectAccessible(page);
});

test("a read-only member sees results but no controls", async ({ page }) => {
  await signIn(page, "viewer@ovxa.local");
  await expect(page.getByRole("link", { name: "New experiment" })).toHaveCount(0);
  await page.goto("/experiments/new");
  await expect(page.getByText("Your role can view experiments but not create them.")).toBeVisible();
  await page.goto("/settings");
  await expect(page.getByRole("heading", { name: "Members" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "API keys" })).toHaveCount(0);
});

test("signed-out visitors are sent to the login page and back", async ({ page }) => {
  await page.goto("/costs");
  await expect(page).toHaveURL(/\/login/);
  await expectAccessible(page);
  await page.getByLabel("Email").fill("demo@ovxa.local");
  await page.getByLabel("Password").fill("wrong");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("alert").first()).toBeVisible();
});

test("search opens a page from the keyboard", async ({ page }) => {
  await signIn(page);
  await page.keyboard.press("Control+k");
  await page.keyboard.type("scenarios");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { name: "Scenarios", level: 1 })).toBeVisible();
});

for (const theme of ["light", "dark"]) {
  test(`every page is accessible in the ${theme} theme`, async ({ page }) => {
    await page.addInitScript((t) => localStorage.setItem("ovxa.theme", t), theme);
    await signIn(page);
    for (const path of [
      "/",
      "/experiments",
      "/live",
      "/sessions",
      "/compare",
      "/agents",
      "/scenarios",
      "/costs",
      "/settings",
    ]) {
      await page.goto(path);
      await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
      await expect(page.getByRole("status", { name: "Loading" })).toHaveCount(0);
      await expectAccessible(page);
    }
  });
}
