"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Archive, Copy, Scale } from "lucide-react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useState } from "react";
import { LaunchButton } from "@/components/launch-button";
import { RunTable } from "@/components/run-table";
import {
  Button,
  ButtonLink,
  Dialog,
  Empty,
  Estimated,
  Field,
  InlineError,
  INPUT,
  Loaded,
  PageHeader,
  Panel,
  Stat,
  StatRow,
} from "@/components/ui";
import { api, unwrap } from "@/lib/api";
import { count, duration, money, words } from "@/lib/format";
import { useSession } from "@/lib/session";

export default function ExperimentPage() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const queryClient = useQueryClient();
  const { organization } = useSession();
  const params = { path: { id } };
  const query = useQuery({
    queryKey: ["live", "experiment", id],
    queryFn: () => unwrap(api.GET("/api/v1/experiments/{id}", { params })),
    refetchInterval: 10_000,
  });
  const [cloneName, setCloneName] = useState<string | null>(null);
  const clone = useMutation({
    mutationFn: (name: string) => unwrap(api.POST("/api/v1/experiments/{id}/clone", { params, body: { name } })),
    onSuccess: (copy) => {
      setCloneName(null);
      router.push(`/experiments/${copy.id}`);
    },
  });
  const archive = useMutation({
    mutationFn: () => unwrap(api.POST("/api/v1/experiments/{id}/archive", { params })),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["live"] }),
  });

  return (
    <Loaded query={query}>
      {(e) => (
        <>
          <PageHeader
            title={e.name}
            description={
              <>
                {e.description && <p>{e.description}</p>}
                <p>
                  {e.project_name}, {e.environment_name}. Created by {e.created_by}.
                  {e.cloned_from && (
                    <>
                      {" "}
                      Cloned from{" "}
                      <Link className="text-ink underline" href={`/experiments/${e.cloned_from}`}>
                        another experiment
                      </Link>
                      .
                    </>
                  )}
                </p>
              </>
            }
            actions={
              organization.can_execute && (
                <>
                  <Button onClick={() => setCloneName(`${e.name} copy`)}>
                    <Copy size={14} aria-hidden /> Clone
                  </Button>
                  {e.archived_at ? (
                    <Button disabled>Archived</Button>
                  ) : (
                    <>
                      <Button disabled={archive.isPending} onClick={() => archive.mutate()}>
                        <Archive size={14} aria-hidden /> Archive
                      </Button>
                      <LaunchButton experiment={e} />
                    </>
                  )}
                </>
              )
            }
          />
          <InlineError error={archive.error} />
          <div className="grid gap-5">
            <StatRow className="grid-cols-2 lg:grid-cols-4">
              <Stat
                label="Sessions per run"
                value={e.plan.total_sessions.toLocaleString("en-US")}
                note={`${count(e.repetitions, "repetition")}, ${e.concurrency} at a time`}
              />
              <Stat
                label="Expected duration"
                value={`Up to ${duration(e.plan.max_duration_seconds * 1_000)}`}
                note={`At least ${duration(e.plan.min_duration_seconds * 1_000)}`}
              />
              <Stat
                label="Expected cost"
                value={
                  <>
                    Up to {money(e.plan.max_cost_micros)}
                    <Estimated />
                  </>
                }
                note={`At least ${money(e.plan.min_cost_micros)}`}
              />
              <Stat
                label="Run budget"
                value={e.budget_micros == null ? "No limit" : money(e.budget_micros)}
                note={e.browsers.map(words).join(", ")}
              />
            </StatRow>
            <div className="grid items-start gap-5 lg:grid-cols-2">
              <Panel title="Agent versions" flush>
                <ul>
                  {e.agents.map((a) => (
                    <li key={a.agent_version_id} className="border-b px-4 py-2 last:border-0">
                      <Link href={`/agents/${a.agent_id}`} className="hover:underline">
                        {a.name}
                      </Link>{" "}
                      <span className="text-soft">{a.version}</span>
                    </li>
                  ))}
                </ul>
              </Panel>
              <Panel title="Scenarios" flush>
                <ul className="max-h-64 overflow-y-auto">
                  {e.scenarios.map((s) => (
                    <li key={s.scenario_version_id} className="border-b px-4 py-2 last:border-0">
                      <Link href={`/scenarios/${s.scenario_id}`} className="hover:underline">
                        {s.name}
                      </Link>{" "}
                      <span className="text-soft">version {s.version}</span>
                    </li>
                  ))}
                </ul>
              </Panel>
            </div>
            <Panel
              title="Runs"
              aside={
                e.runs.length >= 2 && (
                  <ButtonLink
                    className="h-7"
                    href={`/compare?baseline_run=${e.runs[1]!.id}&candidate_run=${e.runs[0]!.id}`}
                  >
                    <Scale size={14} aria-hidden /> Compare last two
                  </ButtonLink>
                )
              }
              flush
            >
              {e.runs.length === 0 ? (
                <Empty title="Not run yet">Launch a run to get verdicts.</Empty>
              ) : (
                <RunTable runs={e.runs} showExperiment={false} />
              )}
            </Panel>
          </div>
          <Dialog
            open={cloneName !== null}
            onOpenChange={(open) => !open && setCloneName(null)}
            title="Clone experiment"
            description="The copy has the same design and no runs."
          >
            <form
              className="grid gap-4"
              onSubmit={(event) => {
                event.preventDefault();
                clone.mutate(cloneName ?? "");
              }}
            >
              <Field label="Name">
                <input
                  className={INPUT}
                  value={cloneName ?? ""}
                  onChange={(event) => setCloneName(event.target.value)}
                  maxLength={160}
                  required
                />
              </Field>
              <InlineError error={clone.error} />
              <Button type="submit" variant="primary" className="justify-self-end" disabled={clone.isPending}>
                Clone
              </Button>
            </form>
          </Dialog>
        </>
      )}
    </Loaded>
  );
}
