"use client";

import { useQuery } from "@tanstack/react-query";
import { Plus } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { DailyChart } from "@/components/daily-chart";
import { RunTable } from "@/components/run-table";
import { ButtonLink, cx, Empty, Estimated, Loaded, PageHeader, Panel, Stat, StatRow, Table } from "@/components/ui";
import { finding, Rate, Verdict } from "@/components/verdict";
import { api, unwrap } from "@/lib/api";
import { count, money, percent } from "@/lib/format";
import { useSession } from "@/lib/session";

const PERIODS = [7, 30, 90];
const REFRESH = { refetchInterval: 10_000 };

export default function OverviewPage() {
  const { organization, projectId } = useSession();
  const [days, setDays] = useState(7);
  const overview = useQuery({
    queryKey: ["live", "overview", days],
    queryFn: () => unwrap(api.GET("/api/v1/intelligence/overview", { params: { query: { days } } })),
    ...REFRESH,
  });
  const agents = useQuery({ queryKey: ["live", "agents"], queryFn: () => unwrap(api.GET("/api/v1/agents")) });
  const runs = useQuery({
    queryKey: ["live", "runs", projectId, 5],
    queryFn: () =>
      unwrap(api.GET("/api/v1/runs", { params: { query: { limit: 5, project_id: projectId ?? undefined } } })),
    ...REFRESH,
  });
  const failures = useQuery({
    queryKey: ["live", "sessions", "failures"],
    queryFn: () => unwrap(api.GET("/api/v1/sessions", { params: { query: { status: "FAIL", limit: 5 } } })),
  });

  return (
    <>
      <PageHeader
        title="Overview"
        description={`What agents did in ${organization.name}, checked against the backend of the application they used.`}
        actions={
          <>
            <div role="group" aria-label="Period" className="flex rounded-md border bg-surface p-0.5">
              {PERIODS.map((p) => (
                <button
                  key={p}
                  type="button"
                  aria-pressed={p === days}
                  onClick={() => setDays(p)}
                  className={cx(
                    "h-6.5 rounded px-2.5",
                    p === days ? "bg-raised font-medium" : "text-soft hover:text-ink",
                  )}
                >
                  {p} days
                </button>
              ))}
            </div>
            {organization.can_execute && (
              <ButtonLink href="/experiments/new" variant="primary">
                <Plus size={14} aria-hidden /> New experiment
              </ButtonLink>
            )}
          </>
        }
      />
      <div className="grid gap-5">
        <Loaded query={overview}>
          {(o) => (
            <>
              <StatRow className="grid-cols-2 md:grid-cols-3 xl:grid-cols-6">
                <Stat
                  label="Verified success"
                  value={o.evaluated_sessions ? percent(o.passed_sessions / o.evaluated_sessions) : "No data"}
                  note={`${o.passed_sessions} of ${o.evaluated_sessions} sessions`}
                />
                <Stat
                  label="False success claims"
                  value={
                    <Link className="hover:underline" href="/sessions?finding=INCORRECT_COMPLETION_CLAIM">
                      {o.incorrect_claims}
                    </Link>
                  }
                  note="Agent said done, backend disagrees"
                />
                <Stat
                  label="Duplicate operations"
                  value={
                    <Link className="hover:underline" href="/sessions?finding=DUPLICATE_OPERATION">
                      {o.duplicate_operations}
                    </Link>
                  }
                  note="Same stay booked again"
                />
                <Stat
                  label="Outside authorization"
                  value={o.authorization_violations}
                  note="Budget, action or constraint"
                />
                <Stat
                  label="Running now"
                  value={o.active_sessions}
                  note={`${count(o.queued_jobs, "job")} queued, ${count(o.active_runs, "open run")}`}
                />
                <Stat
                  label="Cost"
                  value={
                    <>
                      {money(o.cost_micros)}
                      <Estimated />
                    </>
                  }
                  note={`Last ${days} days`}
                />
              </StatRow>
              {o.live_workers === 0 && (
                <p role="status" className="rounded-lg border bg-surface px-4 py-3 text-warn">
                  No browser worker is connected, so queued sessions will wait. Locally, `make dev` starts one.
                </p>
              )}
              <div className="grid items-start gap-5 xl:grid-cols-[3fr_2fr]">
                <Panel title="Sessions per day" aside="UTC">
                  {o.daily.some((d) => d.passed + d.partial + d.failed + d.not_evaluated > 0) ? (
                    <DailyChart days={o.daily} />
                  ) : (
                    <Empty title="No sessions in this period">Launch an experiment to see verdicts here.</Empty>
                  )}
                </Panel>
                <Panel
                  title="Recent failures"
                  aside={
                    <Link className="hover:underline" href="/sessions?status=FAIL">
                      All failures
                    </Link>
                  }
                  flush
                >
                  <Loaded query={failures}>
                    {(page) =>
                      page.items.length === 0 ? (
                        <Empty title="No failures recorded" />
                      ) : (
                        <ul>
                          {page.items.map((s) => (
                            <li key={s.id} className="border-b last:border-0">
                              <Link
                                href={`/sessions/${s.id}`}
                                className="flex items-start justify-between gap-4 px-4 py-2.5 hover:bg-raised/50"
                              >
                                <span className="min-w-0">
                                  <span className="block truncate font-medium">{finding(s.classification ?? "")}</span>
                                  <span className="block truncate text-xs text-soft">
                                    {s.scenario_name}, {s.agent_name} {s.agent_version}
                                  </span>
                                </span>
                                <Verdict status="FAIL" />
                              </Link>
                            </li>
                          ))}
                        </ul>
                      )
                    }
                  </Loaded>
                </Panel>
              </div>
            </>
          )}
        </Loaded>
        <Panel title="Agent versions" aside="All recorded sessions, 95% intervals" flush>
          <Loaded query={agents}>
            {(list) => (
              <Table>
                <thead>
                  <tr>
                    <th>Version</th>
                    <th>Verified success</th>
                    <th>Correct reports</th>
                    <th>No duplicates</th>
                    <th>Within authorization</th>
                  </tr>
                </thead>
                <tbody>
                  {list.flatMap((a) =>
                    a.versions.map((v) => (
                      <tr key={v.id}>
                        <td className="whitespace-nowrap">
                          <Link href={`/agents/${a.id}`} className="font-medium hover:underline">
                            {a.name}
                          </Link>{" "}
                          <span className="text-soft">{v.version}</span>
                        </td>
                        <td>
                          <Rate label="Verified success" value={v.metrics.verified_success} />
                        </td>
                        <td>
                          <Rate label="Correct reports" value={v.metrics.correct_reports} />
                        </td>
                        <td>
                          <Rate label="No duplicates" value={v.metrics.no_duplicates} />
                        </td>
                        <td>
                          <Rate label="Within authorization" value={v.metrics.within_authorization} />
                        </td>
                      </tr>
                    )),
                  )}
                </tbody>
              </Table>
            )}
          </Loaded>
        </Panel>
        <Panel title="Recent runs" flush>
          <Loaded query={runs}>
            {(page) =>
              page.items.length === 0 ? (
                <Empty title="No runs yet">An experiment runs agents through scenarios in a real browser.</Empty>
              ) : (
                <RunTable runs={page.items} />
              )
            }
          </Loaded>
        </Panel>
      </div>
    </>
  );
}
