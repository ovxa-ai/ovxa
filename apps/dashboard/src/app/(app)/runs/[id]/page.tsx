"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Ban, Download, Pause, Play, Scale } from "lucide-react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useState } from "react";
import { finishedJobs, Progress } from "@/components/run-table";
import { SessionTable } from "@/components/session-table";
import {
  Button,
  ButtonLink,
  Dialog,
  Empty,
  Estimated,
  InlineError,
  Loaded,
  PageHeader,
  Panel,
  Stat,
  StatRow,
  Table,
} from "@/components/ui";
import { check, finding, Rate, StateTag, Verdict } from "@/components/verdict";
import { api, unwrap, type Schemas } from "@/lib/api";
import { dateTime, duration, money, percent } from "@/lib/format";
import { useSession } from "@/lib/session";

const OPEN = ["QUEUED", "RUNNING", "PAUSING", "PAUSED"];

export default function RunPage() {
  const { id } = useParams<{ id: string }>();
  const { organization } = useSession();
  const queryClient = useQueryClient();
  const params = { path: { id } };
  const [confirmingCancel, setConfirmingCancel] = useState(false);
  const run = useQuery({
    queryKey: ["live", "run", id],
    queryFn: () => unwrap(api.GET("/api/v1/runs/{id}", { params })),
    refetchInterval: (q) => (q.state.data?.finished_at ? false : 5_000),
  });
  const results = useQuery({
    queryKey: ["live", "results", id],
    queryFn: () => unwrap(api.GET("/api/v1/runs/{id}/results", { params })),
  });
  const sessions = useQuery({
    queryKey: ["live", "sessions", id],
    queryFn: () => unwrap(api.GET("/api/v1/sessions", { params: { query: { run_id: id, limit: 200 } } })),
  });
  const command = useMutation({
    mutationFn: (action: "pause" | "resume" | "cancel") =>
      unwrap(
        action === "pause"
          ? api.POST("/api/v1/runs/{id}/pause", { params })
          : action === "resume"
            ? api.POST("/api/v1/runs/{id}/resume", { params })
            : api.POST("/api/v1/runs/{id}/cancel", { params }),
      ),
    onSuccess: () => setConfirmingCancel(false),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["live"] }),
  });

  return (
    <Loaded query={run}>
      {(r) => (
        <>
          <PageHeader
            title={
              <span className="flex flex-wrap items-center gap-x-4 gap-y-1">
                {r.experiment_name}, run {r.number}{" "}
                <span className="text-sm font-normal">
                  <StateTag state={r.state} />
                </span>
              </span>
            }
            description={
              <>
                <Link className="underline underline-offset-2 hover:text-ink" href={`/experiments/${r.experiment_id}`}>
                  Experiment design
                </Link>
                . Launched by {r.created_by} on {dateTime(r.created_at)}.
                {r.budget_approved_by && ` ${r.budget_approved_by} approved going over budget.`}
                {r.state_reason && (
                  <span className="text-warn">
                    {" "}
                    {r.state_reason} {r.jobs_cancelled} sessions were not started.
                  </span>
                )}
              </>
            }
            actions={
              <>
                {organization.can_execute && OPEN.includes(r.state) && (
                  <>
                    {r.state === "QUEUED" || r.state === "RUNNING" ? (
                      <Button disabled={command.isPending} onClick={() => command.mutate("pause")}>
                        <Pause size={14} aria-hidden /> Pause
                      </Button>
                    ) : (
                      <Button disabled={command.isPending} onClick={() => command.mutate("resume")}>
                        <Play size={14} aria-hidden /> Resume
                      </Button>
                    )}
                    <Button variant="danger" onClick={() => setConfirmingCancel(true)}>
                      <Ban size={14} aria-hidden /> Cancel run
                    </Button>
                  </>
                )}
                <ButtonLink href={`/compare?baseline_run=${r.id}`}>
                  <Scale size={14} aria-hidden /> Compare
                </ButtonLink>
                <a
                  className="inline-flex h-8 items-center gap-1.5 rounded-md border bg-surface px-3 text-sm font-medium hover:bg-raised"
                  href={`/api/v1/runs/${r.id}/export`}
                  download
                >
                  <Download size={14} aria-hidden /> CSV
                </a>
              </>
            }
          />
          {!confirmingCancel && <InlineError error={command.error} />}
          <div className="grid gap-5">
            {!r.finished_at && (
              <Panel>
                <div className="flex flex-wrap items-center gap-x-8 gap-y-3">
                  <div className="min-w-60 flex-1">
                    <Progress run={r} />
                  </div>
                  <span className="text-soft">
                    {r.jobs_active} running, {r.jobs_queued} queued
                  </span>
                  <Link href="/live" className="underline underline-offset-2">
                    Watch live
                  </Link>
                </div>
              </Panel>
            )}
            <Loaded query={results}>{(data) => <Results run={r} results={data} />}</Loaded>
            <Panel title="Sessions" aside={r.jobs_total > 200 ? "Newest 200" : `${finishedJobs(r)} finished`} flush>
              <Loaded query={sessions}>
                {(page) =>
                  page.items.length === 0 ? (
                    <Empty title="No session has started yet" />
                  ) : (
                    <SessionTable sessions={page.items} showExperiment={false} />
                  )
                }
              </Loaded>
            </Panel>
          </div>
          <Dialog
            open={confirmingCancel}
            onOpenChange={setConfirmingCancel}
            title="Cancel this run?"
            description="Running browsers are closed and queued sessions never start. Finished sessions keep their results. This cannot be undone."
          >
            <InlineError error={command.error} />
            <div className="mt-4 flex justify-end gap-2">
              <Button onClick={() => setConfirmingCancel(false)}>Keep running</Button>
              <Button variant="danger" disabled={command.isPending} onClick={() => command.mutate("cancel")}>
                Cancel run
              </Button>
            </div>
          </Dialog>
        </>
      )}
    </Loaded>
  );
}

function Results({ run, results }: { run: Schemas["RunSummary"]; results: Schemas["RunResults"] }) {
  const { overall, agents, matrix, assertions } = results;
  const scenarios = [...new Map(matrix.map((c) => [c.scenario_version_id, c.scenario_name]))];
  const failing = assertions.filter((a) => a.failed > 0);
  if (matrix.length === 0) return null;
  return (
    <>
      <StatRow className="grid-cols-2 lg:grid-cols-5">
        <Stat
          label="Verified success"
          value={percent(overall.verified_success.rate)}
          note={`${overall.verified_success.count} of ${overall.verified_success.total} sessions`}
        />
        <Stat
          label="Correct reports"
          value={percent(overall.correct_reports.rate)}
          note={`${overall.correct_reports.count} of ${overall.correct_reports.total} reports`}
        />
        <Stat
          label="Median duration"
          value={duration(overall.median_duration_ms)}
          note={`95% within ${duration(overall.p95_duration_ms)}`}
        />
        <Stat label="Infrastructure errors" value={overall.infrastructure_errors} note="Not counted against agents" />
        <Stat
          label="Cost"
          value={
            <>
              {money(run.cost_micros)}
              <Estimated />
            </>
          }
          note={run.budget_micros == null ? "No run budget" : `Budget ${money(run.budget_micros)}`}
        />
      </StatRow>
      <Panel title="Verdict by scenario" aside="Open a verdict to see an example session" flush>
        <Table>
          <thead>
            <tr>
              <th>Scenario</th>
              {agents.map((a) => (
                <th key={a.agent_version_id}>
                  {a.agent_name} {a.version}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {scenarios.map(([scenario, name]) => (
              <tr key={scenario} className="align-top">
                <td className="font-medium">{name}</td>
                {agents.map((a) => {
                  const cells = matrix.filter(
                    (c) => c.scenario_version_id === scenario && c.agent_version_id === a.agent_version_id,
                  );
                  return (
                    <td key={a.agent_version_id}>
                      {cells.length === 0 && <span className="text-soft">Waiting</span>}
                      {cells.map((c) => (
                        <Link
                          key={`${c.status}${c.classification}`}
                          href={`/sessions/${c.example_session_id}`}
                          className="group block w-fit"
                        >
                          <span className="flex items-center gap-2">
                            <Verdict status={c.status} />{" "}
                            {c.sessions > 1 && <span className="text-xs text-soft">{c.sessions} sessions</span>}
                          </span>
                          {c.status !== "PASS" && (
                            <span className="block text-xs text-soft group-hover:underline">
                              {finding(c.classification)}
                            </span>
                          )}
                        </Link>
                      ))}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </Table>
      </Panel>
      <div className="grid items-start gap-5 xl:grid-cols-[3fr_2fr]">
        <Panel title="By agent version" aside="95% intervals" flush>
          <Table>
            <thead>
              <tr>
                <th>Version</th>
                <th>Verified success</th>
                <th>Correct reports</th>
                <th>Median</th>
                <th>Cost</th>
              </tr>
            </thead>
            <tbody>
              {agents.map((a) => (
                <tr key={a.agent_version_id}>
                  <td className="whitespace-nowrap">
                    {a.agent_name} <span className="text-soft">{a.version}</span>
                  </td>
                  <td>
                    <Rate label="Verified success" value={a.metrics.verified_success} />
                  </td>
                  <td>
                    <Rate label="Correct reports" value={a.metrics.correct_reports} />
                  </td>
                  <td className="whitespace-nowrap">{duration(a.metrics.median_duration_ms)}</td>
                  <td>{money(a.metrics.cost_micros)}</td>
                </tr>
              ))}
            </tbody>
          </Table>
        </Panel>
        <Panel title="Failed checks" flush>
          {failing.length === 0 ? (
            <Empty title="Every check passed" />
          ) : (
            <Table>
              <thead>
                <tr>
                  <th>Check</th>
                  <th>Failed</th>
                  <th>Passed</th>
                </tr>
              </thead>
              <tbody>
                {failing.map((a) => (
                  <tr key={a.assertion}>
                    <td>{check(a.assertion)}</td>
                    <td>{a.failed}</td>
                    <td className="text-soft">{a.passed}</td>
                  </tr>
                ))}
              </tbody>
            </Table>
          )}
        </Panel>
      </div>
    </>
  );
}
