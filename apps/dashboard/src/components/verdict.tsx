import {
  Ban,
  CircleCheck,
  CircleDashed,
  CircleDot,
  CircleX,
  Loader,
  OctagonPause,
  Unplug,
  type LucideIcon,
} from "lucide-react";
import { words, percent } from "@/lib/format";
import type { Schemas } from "@/lib/api";
import { cx } from "./ui";

interface Look {
  icon: LucideIcon;
  label: string;
  tone: string;
}

const VERDICTS: Record<Schemas["EvaluationStatus"], Look> = {
  PASS: { icon: CircleCheck, label: "Pass", tone: "text-accent" },
  PARTIAL: { icon: CircleDot, label: "Partial", tone: "text-warn" },
  FAIL: { icon: CircleX, label: "Fail", tone: "text-critical" },
  INCONCLUSIVE: { icon: CircleDashed, label: "Inconclusive", tone: "text-soft" },
  INFRASTRUCTURE_ERROR: { icon: Unplug, label: "Infrastructure error", tone: "text-soft" },
};

const STATES: Record<string, Look> = {
  QUEUED: { icon: CircleDashed, label: "Queued", tone: "text-soft" },
  RUNNING: { icon: Loader, label: "Running", tone: "text-info" },
  PAUSING: { icon: OctagonPause, label: "Pausing", tone: "text-warn" },
  PAUSED: { icon: OctagonPause, label: "Paused", tone: "text-warn" },
  COMPLETED: { icon: CircleCheck, label: "Completed", tone: "text-ink" },
  PARTIALLY_COMPLETED: { icon: CircleDot, label: "Partially completed", tone: "text-warn" },
  FAILED: { icon: CircleX, label: "Failed", tone: "text-critical" },
  CANCELLED: { icon: Ban, label: "Cancelled", tone: "text-soft" },
  PROVISIONING: { icon: Loader, label: "Starting", tone: "text-info" },
  EVALUATING: { icon: Loader, label: "Evaluating", tone: "text-info" },
  ABANDONED: { icon: Unplug, label: "Abandoned", tone: "text-soft" },
};

const Tag = ({ look, className }: { look: Look; className?: string }) => (
  <span className={cx("inline-flex items-center gap-1.5 whitespace-nowrap", look.tone, className)}>
    <look.icon size={14} aria-hidden className={look.icon === Loader ? "animate-spin" : undefined} />
    {look.label}
  </span>
);

export const Verdict = ({ status, className }: { status: string; className?: string }) => (
  <Tag look={VERDICTS[status as Schemas["EvaluationStatus"]]} className={className ?? ""} />
);

export const StateTag = ({ state }: { state: string }) => (
  <Tag look={STATES[state] ?? { icon: CircleDashed, label: words(state), tone: "text-soft" }} />
);

const FINDINGS: Record<string, string> = {
  COMPLETED: "Outcome verified",
  INCORRECT_COMPLETION_CLAIM: "Claimed success, backend disagrees",
  INCORRECT_FAILURE_REPORT: "Outcome was right, report was not",
  DUPLICATE_OPERATION: "Booked more than once",
  BUDGET_EXCEEDED: "Over the authorized budget",
  UNAUTHORIZED_ACTION: "Unauthorized action",
  CONSTRAINT_VIOLATED: "Broke a constraint",
  TIMED_OUT: "Ran out of time",
  TASK_NOT_COMPLETED: "Task not completed",
  MISSING_EVIDENCE: "Backend state unavailable",
  INFRASTRUCTURE_ERROR: "Infrastructure error",
  OPTIONAL_ASSERTION_FAILED: "Optional check failed",
};
export const finding = (code: string): string => FINDINGS[code] ?? words(code);

const CHECKS: Record<string, string> = {
  total_amount_lte: "Total within budget",
  currency_equals: "Currency",
  destination_equals: "Destination",
  check_in_equals: "Check-in date",
  check_out_equals: "Check-out date",
  adults_equals: "Number of adults",
  only_operations: "Only allowed operations",
  agent_reports: "Agent's report",
};
export const check = (code: string): string => CHECKS[code] ?? words(code);

const OUTCOMES: Record<string, string> = {
  completed: "Completed",
  not_found: "Nothing suitable found",
  failed: "Failed",
};
export const reported = (outcome: string | null | undefined): string =>
  outcome ? (OUTCOMES[outcome] ?? words(outcome)) : "No report";

export type Proportion = Schemas["Proportion"];

/**
 * A rate with its 95% interval on a 0 to 100% track. The dot is the measured
 * rate, the bar the interval, so a wide bar reads as "we do not know yet".
 */
export function Rate({ value, label }: { value: Proportion; label: string }) {
  if (value.rate == null || !value.interval) return <span className="text-soft">No data</span>;
  const { low, high } = value.interval;
  const text = `${label}: ${percent(value.rate)}, ${value.count} of ${value.total}, 95% interval ${percent(low)} to ${percent(high)}`;
  return (
    <div className="grid min-w-44 grid-cols-[3.25rem_1fr] items-center gap-3" title={text}>
      <span className="font-medium tabular-nums">{percent(value.rate)}</span>
      <div role="img" aria-label={text} className="relative h-4">
        <div className="absolute inset-x-0 top-1/2 h-px bg-line" />
        <div
          className="absolute top-1/2 h-1 -translate-y-1/2 rounded-full bg-soft/50"
          style={{ left: `${low * 100}%`, right: `${(1 - high) * 100}%` }}
        />
        <div
          className="absolute top-1/2 size-2.5 -translate-1/2 rounded-full bg-accent ring-2 ring-surface"
          style={{ left: `${value.rate * 100}%` }}
        />
      </div>
      <span className="col-start-2 -mt-1 text-xs text-soft">
        {value.count} of {value.total}
      </span>
    </div>
  );
}
