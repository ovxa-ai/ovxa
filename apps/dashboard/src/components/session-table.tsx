import Link from "next/link";
import type { Schemas } from "@/lib/api";
import { dateTime, duration } from "@/lib/format";
import { Table } from "./ui";
import { finding, reported, StateTag, Verdict } from "./verdict";

/** What the agent said next to what the backend showed. */
export function SessionTable({
  sessions,
  showExperiment = true,
}: {
  sessions: Schemas["SessionSummary"][];
  showExperiment?: boolean;
}) {
  return (
    <Table>
      <thead>
        <tr>
          <th>Scenario</th>
          <th>Agent</th>
          <th>Agent said</th>
          <th>OVXA verified</th>
          <th>Duration</th>
          <th>Started</th>
        </tr>
      </thead>
      <tbody>
        {sessions.map((s) => (
          <tr key={s.id} className="hover:bg-raised/50">
            <td>
              <Link href={`/sessions/${s.id}`} className="font-medium hover:underline">
                {s.scenario_name}
              </Link>
              <div className="text-xs text-soft">
                {showExperiment && `${s.experiment_name}, run ${s.run_number}, `}
                {s.browser}, repetition {s.repetition}
                {s.attempt > 1 && `, attempt ${s.attempt}`}
              </div>
            </td>
            <td className="whitespace-nowrap">
              {s.agent_name} <span className="text-soft">{s.agent_version}</span>
            </td>
            <td className="whitespace-nowrap">
              {s.status ? reported(s.reported_outcome) : <span className="text-soft">–</span>}
            </td>
            <td>
              {s.status ? (
                <>
                  <Verdict status={s.status} />
                  {s.status !== "PASS" && <div className="text-xs text-soft">{finding(s.classification ?? "")}</div>}
                </>
              ) : (
                <StateTag state={s.state} />
              )}
            </td>
            <td className="whitespace-nowrap">{duration(s.duration_ms)}</td>
            <td className="whitespace-nowrap text-soft">{dateTime(s.created_at)}</td>
          </tr>
        ))}
      </tbody>
    </Table>
  );
}
