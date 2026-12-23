"use client";

import { useQuery } from "@tanstack/react-query";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense } from "react";
import { cx, Empty, ErrorState, Field, INPUT, LoadingRows, PageHeader, Panel, Table } from "@/components/ui";
import { Rate } from "@/components/verdict";
import { api, unwrap, type Schemas } from "@/lib/api";
import { duration, money, percent } from "@/lib/format";

const VERDICTS: Record<Schemas["Verdict"], { label: string; tone: string }> = {
  IMPROVEMENT: { label: "Better", tone: "text-accent" },
  REGRESSION: { label: "Worse", tone: "text-critical" },
  NO_SIGNIFICANT_CHANGE: { label: "No clear difference", tone: "text-soft" },
  INSUFFICIENT_DATA: { label: "Too few sessions", tone: "text-soft" },
};

export default function ComparePage() {
  return (
    <Suspense fallback={<LoadingRows />}>
      <Compare />
    </Suspense>
  );
}

function Compare() {
  const router = useRouter();
  const search = useSearchParams();
  const get = (name: string): string | undefined => search.get(name) ?? undefined;
  const runs = useQuery({
    queryKey: ["live", "runs", "compare"],
    queryFn: () => unwrap(api.GET("/api/v1/runs", { params: { query: { limit: 200 } } })),
  });
  const agents = useQuery({ queryKey: ["agents"], queryFn: () => unwrap(api.GET("/api/v1/agents")) });
  const query = {
    baseline_run_id: get("baseline_run"),
    baseline_agent_version_id: get("baseline_version"),
    candidate_run_id: get("candidate_run"),
    candidate_agent_version_id: get("candidate_version"),
  };
  const ready =
    (query.baseline_run_id ?? query.baseline_agent_version_id) !== undefined &&
    (query.candidate_run_id ?? query.candidate_agent_version_id) !== undefined;
  const report = useQuery({
    queryKey: ["live", "comparison", query],
    queryFn: () => unwrap(api.GET("/api/v1/intelligence/comparisons", { params: { query } })),
    enabled: ready,
  });
  const set = (name: string, value: string): void => {
    const next = new URLSearchParams(search);
    if (value) next.set(name, value);
    else next.delete(name);
    router.replace(`/compare?${next}`);
  };
  const side = (title: string, prefix: "baseline" | "candidate") => (
    <Panel title={title}>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Run">
          <select
            className={INPUT}
            value={get(`${prefix}_run`) ?? ""}
            onChange={(e) => set(`${prefix}_run`, e.target.value)}
          >
            <option value="">All runs</option>
            {runs.data?.items.map((r) => (
              <option key={r.id} value={r.id}>
                {r.experiment_name}, run {r.number}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Agent version">
          <select
            className={INPUT}
            value={get(`${prefix}_version`) ?? ""}
            onChange={(e) => set(`${prefix}_version`, e.target.value)}
          >
            <option value="">All versions</option>
            {agents.data?.flatMap((a) =>
              a.versions.map((v) => (
                <option key={v.id} value={v.id}>
                  {a.name} {v.version}
                </option>
              )),
            )}
          </select>
        </Field>
      </div>
    </Panel>
  );
  return (
    <>
      <PageHeader
        title="Compare"
        description="Two runs, two agent versions, or a mix. Only scenarios that both sides ran are counted."
      />
      <div className="grid gap-5">
        <div className="grid gap-5 lg:grid-cols-2">
          {side("Baseline", "baseline")}
          {side("Candidate", "candidate")}
        </div>
        {!ready ? (
          <Panel flush>
            <Empty title="Choose both sides">
              Pick a run or an agent version for the baseline and for the candidate.
            </Empty>
          </Panel>
        ) : report.error ? (
          <Panel flush>
            <ErrorState error={report.error} />
          </Panel>
        ) : !report.data ? (
          <Panel flush>
            <LoadingRows />
          </Panel>
        ) : (
          <Report report={report.data} />
        )}
      </div>
    </>
  );
}

function Report({ report: r }: { report: Schemas["ComparisonReport"] }) {
  const metrics: [string, Schemas["Comparison"]][] = [
    ["Verified success", r.verified_success],
    ["Correct reports", r.correct_reports],
    ["No duplicates", r.no_duplicates],
    ["Within authorization", r.within_authorization],
  ];
  return (
    <>
      {r.warnings.map((w) => (
        <p key={w} role="note" className="text-warn">
          {w}
        </p>
      ))}
      <Panel title="Reliability" aside={`${r.shared_scenarios} shared scenarios`} flush>
        <ComparisonTable rows={metrics} first="Measure" />
      </Panel>
      <Panel title="Verified success by scenario" flush>
        <ComparisonTable rows={r.scenarios.map((s) => [s.name, s.verified_success])} first="Scenario" />
      </Panel>
      <Panel title="Time and cost" aside="Cost is estimated" flush>
        <Table>
          <thead>
            <tr>
              <th>Measure</th>
              <th>Baseline</th>
              <th>Candidate</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>Median duration</td>
              <td>{duration(r.baseline.median_duration_ms)}</td>
              <td>{duration(r.candidate.median_duration_ms)}</td>
            </tr>
            <tr>
              <td>95% of sessions within</td>
              <td>{duration(r.baseline.p95_duration_ms)}</td>
              <td>{duration(r.candidate.p95_duration_ms)}</td>
            </tr>
            <tr>
              <td>Cost</td>
              <td>{money(r.baseline.cost_micros)}</td>
              <td>{money(r.candidate.cost_micros)}</td>
            </tr>
          </tbody>
        </Table>
      </Panel>
      <p className="max-w-3xl text-xs text-soft">
        A difference counts as better or worse only when its 95% interval (Newcombe) excludes zero and each side has at
        least 10 sessions. The intervals assume independent sessions. Repeating a deterministic agent on one scenario
        adds little new information, so its real uncertainty is larger than shown.
      </p>
    </>
  );
}

const points = (x: number): string => `${x > 0 ? "+" : ""}${(x * 100).toFixed(1)}`;

function ComparisonTable({ rows, first }: { rows: [string, Schemas["Comparison"]][]; first: string }) {
  return (
    <Table>
      <thead>
        <tr>
          <th>{first}</th>
          <th>Baseline</th>
          <th>Candidate</th>
          <th>Difference</th>
          <th>Result</th>
        </tr>
      </thead>
      <tbody>
        {rows.map(([name, c]) => (
          <tr key={name}>
            <td className="font-medium">{name}</td>
            <td>
              <Rate label={`${name}, baseline`} value={c.baseline} />
            </td>
            <td>
              <Rate label={`${name}, candidate`} value={c.candidate} />
            </td>
            <td className="whitespace-nowrap">
              {c.difference == null ? (
                <span className="text-soft">–</span>
              ) : (
                <>
                  {points(c.difference)} points
                  {c.interval && (
                    <div className="text-xs text-soft">
                      {points(c.interval.low)} to {points(c.interval.high)}
                    </div>
                  )}
                </>
              )}
            </td>
            <td
              className={cx("whitespace-nowrap", VERDICTS[c.verdict].tone)}
              title={c.difference == null ? undefined : `${percent(c.baseline.rate)} to ${percent(c.candidate.rate)}`}
            >
              {VERDICTS[c.verdict].label}
            </td>
          </tr>
        ))}
      </tbody>
    </Table>
  );
}
