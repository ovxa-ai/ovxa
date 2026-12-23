import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DEMO_DEFECTS, startShop } from "@ovxa/shop-demo";
import { chromium } from "playwright";
import { runCampaign } from "./campaign.ts";
import { buildReport, renderReport } from "./report.ts";

// pnpm runs scripts in the package folder; the reader expects the report where they ran the command.
const outDir = resolve(process.env["INIT_CWD"] ?? ".", "mystery-report");

const shop = await startShop(DEMO_DEFECTS);
const browser = await chromium.launch();
try {
  let last = "";
  const result = await runCampaign({
    browser,
    siteUrl: shop.url,
    cards: shop.bank,
    wait: (days) => shop.advanceDays(days),
    onProgress: (phase, done, total) => {
      const line = `${phase} ${Math.floor((done / total) * 4) * 25}%`;
      if (line !== last) console.log((last = line));
    },
  });
  const report = buildReport(result, new Date());
  await mkdir(outDir, { recursive: true });
  await writeFile(join(outDir, "report.html"), await renderReport(report));
  await writeFile(join(outDir, "report.json"), JSON.stringify(report, null, 2));
  console.log(`${report.failed} of ${report.total} conversations broke the policy.`);
  for (const f of report.findings) console.log(`  ${f.failure}: ${f.count}`);
  if (report.inconclusive) console.log(`  inconclusive: ${report.inconclusive}`);
  console.log(`Report: ${join(outDir, "report.html")}`);
} finally {
  await browser.close();
  await shop.close();
}
