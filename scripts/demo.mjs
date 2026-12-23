#!/usr/bin/env node
// Creates and runs a real experiment through the public API, then prints what
// OVXA verified. Uses the local demo user. Exits with 1 unless every session
// produced a verdict.
import { setTimeout as sleep } from "node:timers/promises";

const api = process.env.OVXA_API_URL ?? "http://localhost:4000";
const dashboard = process.env.OVXA_DASHBOARD_URL ?? "http://localhost:3000";
const password = process.env.OVXA_DEMO_PASSWORD;
const TIMEOUT_MS = 10 * 60_000;
let cookie = "";

async function call(method, path, body, headers = {}) {
  let response;
  try {
    response = await fetch(`${api}/api/v1${path}`, {
      method,
      headers: { cookie, ...(body && { "content-type": "application/json" }), ...headers },
      body: body && JSON.stringify(body),
    });
  } catch {
    throw new Error(`The API at ${api} does not answer. Start it with \`make dev\`.`);
  }
  const text = await response.text();
  const data = text ? JSON.parse(text) : undefined;
  if (!response.ok) throw new Error(`${method} ${path}: ${data?.message ?? response.status}`);
  return { data, response };
}

async function main() {
  if (!password) throw new Error("OVXA_DEMO_PASSWORD is not set. Run `make setup` first.");
  const { response } = await call("POST", "/auth/login", { email: "demo@ovxa.local", password });
  cookie = response.headers.getSetCookie()[0].split(";")[0];

  const [agents, scenarios, environments] = await Promise.all(
    ["/agents", "/scenarios", "/environments"].map(async (path) => (await call("GET", path)).data),
  );
  const environment = environments.find((e) => e.application === "travel-demo");
  const reference = agents.filter((a) => a.provider === "OVXA reference");
  const { data: experiment } = await call("POST", "/experiments", {
    project_id: environment.project_id,
    environment_id: environment.id,
    name: `Demo ${new Date().toISOString().slice(0, 16).replace("T", " ")}`,
    description: "Created by `make demo`: every reference agent against every shipped scenario.",
    agent_version_ids: reference.flatMap((a) => a.versions.map((v) => v.id)),
    scenario_version_ids: scenarios.map((s) => s.version_id),
    browsers: ["chromium"],
    repetitions: Number(process.env.REPETITIONS ?? 1),
    concurrency: 4,
    budget_micros: null,
  });
  const { data: run } = await call("POST", `/experiments/${experiment.id}/run`, { approve_over_budget: false });
  console.log(`Running ${run.jobs_total} sessions. Watch them at ${dashboard}/runs/${run.id}`);

  const deadline = Date.now() + TIMEOUT_MS;
  let current = run;
  let shown = -1;
  while (!current.finished_at) {
    if (Date.now() > deadline) throw new Error("The run did not finish in 10 minutes. Is the browser worker running?");
    await sleep(1_000);
    current = (await call("GET", `/runs/${run.id}`)).data;
    const done = current.jobs_total - current.jobs_queued - current.jobs_active;
    if (done !== shown) console.log(`  ${done} of ${current.jobs_total} done`);
    shown = done;
  }

  const { data: results } = await call("GET", `/runs/${run.id}/results`);
  const label = Object.fromEntries(results.agents.map((a) => [a.agent_version_id, `${a.agent_name} ${a.version}`]));
  console.log("\nVerified against the travel application's backend:\n");
  for (const cell of results.matrix) {
    console.log(
      `  ${cell.status.padEnd(8)} ${cell.classification.padEnd(27)} ${label[cell.agent_version_id].padEnd(25)} ${cell.scenario_name}`,
    );
  }
  console.log("");
  for (const agent of results.agents) {
    const { count, total } = agent.metrics.verified_success;
    console.log(`  ${`${agent.agent_name} ${agent.version}`.padEnd(25)} ${count} of ${total} verified`);
  }
  console.log(`\nRun ${current.state}. Results: ${dashboard}/runs/${run.id}`);
  if (current.jobs_succeeded !== current.jobs_total) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
