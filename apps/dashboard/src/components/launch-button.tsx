"use client";

import { useMutation } from "@tanstack/react-query";
import { Play } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { api, unwrap, type Schemas } from "@/lib/api";
import { money } from "@/lib/format";
import { useSession } from "@/lib/session";
import { Button, Dialog, InlineError } from "./ui";

export const budgetScope = (scope: string): string =>
  scope === "run" ? "the run budget" : "this month's organization budget";

/** Launches a run. An estimate over a budget has to be approved first. */
export function LaunchButton({ experiment }: { experiment: Schemas["ExperimentDetail"] }) {
  const router = useRouter();
  const { organization } = useSession();
  const [confirming, setConfirming] = useState(false);
  // One key per page view: a double click or a retry cannot start two runs.
  const [idempotencyKey, setIdempotencyKey] = useState(() => crypto.randomUUID());
  const launch = useMutation({
    mutationFn: (approve: boolean) =>
      unwrap(
        api.POST("/api/v1/experiments/{id}/run", {
          params: { path: { id: experiment.id }, header: { "Idempotency-Key": `${idempotencyKey}:${approve}` } },
          body: { approve_over_budget: approve },
        }),
      ),
    onSuccess: (run) => {
      setIdempotencyKey(crypto.randomUUID());
      router.push(`/runs/${run.id}`);
    },
  });
  const exceeded = experiment.exceeded_budgets;
  return (
    <>
      <Button
        variant="primary"
        disabled={launch.isPending}
        onClick={() => (exceeded.length > 0 ? setConfirming(true) : launch.mutate(false))}
      >
        <Play size={14} aria-hidden /> {launch.isPending ? "Launching…" : "Launch run"}
      </Button>
      {!confirming && <InlineError error={launch.error} />}
      <Dialog open={confirming} onOpenChange={setConfirming} title="This run could go over budget">
        <div className="grid gap-4">
          <p>
            If every session runs into its time limit, the run costs about {money(experiment.plan.max_cost_micros)}.
            That is more than {exceeded.map((b) => `${budgetScope(b.scope)} of ${money(b.limit_micros)}`).join(" and ")}
            .
          </p>
          <p className="text-soft">
            {organization.can_approve_budget
              ? "If you approve, budgets do not stop this run. The approval is written to the audit log."
              : "An owner or administrator has to approve it."}
          </p>
          <InlineError error={launch.error} />
          <div className="flex justify-end gap-2">
            <Button onClick={() => setConfirming(false)}>Cancel</Button>
            {organization.can_approve_budget && (
              <Button variant="primary" disabled={launch.isPending} onClick={() => launch.mutate(true)}>
                Approve and launch
              </Button>
            )}
          </div>
        </div>
      </Dialog>
    </>
  );
}
