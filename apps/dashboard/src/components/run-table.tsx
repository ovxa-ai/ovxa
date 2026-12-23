import Link from "next/link";
import type { Schemas } from "@/lib/api";
import { dateTime, money } from "@/lib/format";
import { Estimated, Table } from "./ui";
import { StateTag } from "./verdict";

export const finishedJobs = (r: Schemas["RunSummary"]): number => r.jobs_total - r.jobs_queued - r.jobs_active;

export function Progress({ run }: { run: Schemas["RunSummary"] }) {
  const done = finishedJobs(run);
  const share = run.jobs_total === 0 ? 0 : (done / run.jobs_total) * 100;
  return (
    <div className="grid min-w-32 gap-1">
      <div
        role="progressbar"
        aria-label="Finished sessions"
        aria-valuenow={done}
        aria-valuemin={0}
        aria-valuemax={run.jobs_total}
        className="h-1.5 overflow-hidden rounded-full bg-raised"
      >
        <div className="h-full rounded-full bg-info transition-[width] duration-500" style={{ width: `${share}%` }} />
      </div>
      <span className="text-xs text-soft">
        {done} of {run.jobs_total} finished
      </span>
    </div>
  );
}

export function RunTable({ runs, showExperiment = true }: { runs: Schemas["RunSummary"][]; showExperiment?: boolean }) {
  return (
    <Table>
      <thead>
        <tr>
          <th>Run</th>
          <th>State</th>
          <th>Progress</th>
          <th>Verified</th>
          <th>Cost</th>
          <th>Started</th>
        </tr>
      </thead>
      <tbody>
        {runs.map((r) => (
          <tr key={r.id} className="hover:bg-raised/50">
            <td>
              <Link href={`/runs/${r.id}`} className="font-medium hover:underline">
                {showExperiment ? `${r.experiment_name}, run ${r.number}` : `Run ${r.number}`}
              </Link>
              <div className="text-xs text-soft">{r.created_by}</div>
            </td>
            <td>
              <StateTag state={r.state} />
            </td>
            <td>
              <Progress run={r} />
            </td>
            <td className="whitespace-nowrap">
              {r.sessions_passed} of {r.jobs_succeeded}
            </td>
            <td className="whitespace-nowrap">
              {money(r.cost_micros)}
              <Estimated />
            </td>
            <td className="whitespace-nowrap text-soft">{dateTime(r.created_at)}</td>
          </tr>
        ))}
      </tbody>
    </Table>
  );
}
