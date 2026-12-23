"use client";

import { useMutation, useQuery } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { useDeferredValue, useState, type ReactNode } from "react";
import { budgetScope } from "@/components/launch-button";
import { Button, cx, Estimated, Field, InlineError, INPUT, Loaded, PageHeader, Panel } from "@/components/ui";
import { api, errorMessage, unwrap } from "@/lib/api";
import { count, duration, money, parseDollars } from "@/lib/format";
import { useSession } from "@/lib/session";

const BROWSERS = [
  { id: "chromium", label: "Chromium", note: "Engine of Chrome and Edge" },
  { id: "firefox", label: "Firefox", note: "Playwright build" },
  { id: "webkit", label: "WebKit", note: "Not the same as Safari" },
];

function Choice({
  checked,
  onChange,
  disabled,
  title,
  note,
  children,
}: {
  checked: boolean;
  onChange: () => void;
  disabled?: boolean;
  title: ReactNode;
  note?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <label
      className={cx(
        "flex items-start gap-3 border-b px-4 py-2.5 last:border-0",
        disabled ? "opacity-60" : "cursor-pointer hover:bg-raised/50",
      )}
    >
      <input
        type="checkbox"
        className="mt-1 accent-(--accent)"
        checked={checked}
        disabled={disabled}
        onChange={onChange}
      />
      <span className="min-w-0 flex-1">
        <span className="block font-medium">{title}</span>
        {note && <span className="block text-xs text-soft">{note}</span>}
      </span>
      {children}
    </label>
  );
}

const toggled = (list: string[], id: string): string[] =>
  list.includes(id) ? list.filter((x) => x !== id) : [...list, id];
const between = (text: string, min: number, max: number): number | undefined => {
  const n = Number(text);
  return Number.isInteger(n) && n >= min && n <= max ? n : undefined;
};

export default function NewExperimentPage() {
  const router = useRouter();
  const { projectId, organization } = useSession();
  const environments = useQuery({ queryKey: ["environments"], queryFn: () => unwrap(api.GET("/api/v1/environments")) });
  const projects = useQuery({ queryKey: ["projects"], queryFn: () => unwrap(api.GET("/api/v1/projects")) });
  const agents = useQuery({ queryKey: ["agents"], queryFn: () => unwrap(api.GET("/api/v1/agents")) });
  const scenarios = useQuery({ queryKey: ["scenarios"], queryFn: () => unwrap(api.GET("/api/v1/scenarios")) });
  const overview = useQuery({
    queryKey: ["live", "overview", 7],
    queryFn: () => unwrap(api.GET("/api/v1/intelligence/overview")),
  });

  const [name, setName] = useState("");
  const [chosenEnvironment, setEnvironment] = useState<string | null>(null);
  const [versions, setVersions] = useState<string[]>([]);
  const [cases, setCases] = useState<string[]>([]);
  const [browsers, setBrowsers] = useState<string[]>(["chromium"]);
  const [repetitions, setRepetitions] = useState("3");
  const [concurrency, setConcurrency] = useState("2");
  const [budget, setBudget] = useState("");

  const inProject = environments.data?.filter((e) => !projectId || e.project_id === projectId);
  const environment = inProject?.find((e) => e.id === chosenEnvironment) ?? inProject?.[0];
  const matching = scenarios.data?.filter((s) => s.application === environment?.application);
  const repeat = between(repetitions, 1, 1_000);
  const parallel = between(concurrency, 1, 100);
  const budgetMicros = budget.trim() === "" ? null : parseDollars(budget);

  const missing = [
    versions.length === 0 && "an agent version",
    cases.length === 0 && "a scenario",
    browsers.length === 0 && "a browser",
  ].filter((x) => x !== false);
  const valid = missing.length === 0 && repeat !== undefined && parallel !== undefined && budgetMicros !== undefined;
  const design = useDeferredValue(
    valid
      ? {
          agent_version_ids: versions,
          scenario_version_ids: cases,
          browsers,
          repetitions: repeat,
          concurrency: parallel,
          budget_micros: budgetMicros,
        }
      : null,
  );
  const plan = useQuery({
    queryKey: ["plan", design],
    queryFn: () => unwrap(api.POST("/api/v1/experiments/plan", { body: design! })),
    enabled: design !== null,
    placeholderData: (previous) => previous,
    retry: false,
  });
  const create = useMutation({
    mutationFn: () =>
      unwrap(
        api.POST("/api/v1/experiments", {
          body: {
            ...design!,
            name,
            description: "",
            project_id: environment!.project_id,
            environment_id: environment!.id,
          },
        }),
      ),
    onSuccess: (experiment) => router.push(`/experiments/${experiment.id}`),
  });

  if (!organization.can_execute) {
    return <PageHeader title="New experiment" description="Your role can view experiments but not create them." />;
  }
  return (
    <>
      <PageHeader
        title="New experiment"
        description="Every agent version runs every scenario in every browser. The design is fixed once you create it."
      />
      <form
        className="grid items-start gap-5 lg:grid-cols-[minmax(0,1fr)_320px]"
        onSubmit={(e) => {
          e.preventDefault();
          if (valid && environment) create.mutate();
        }}
      >
        <div className="grid min-w-0 gap-5">
          <Panel title="Name and environment">
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Name">
                <input
                  className={INPUT}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  maxLength={160}
                  required
                  placeholder="Checkout regression, May release"
                />
              </Field>
              <Field label="Environment" hint="Agents can only reach this synthetic application.">
                <select
                  className={INPUT}
                  value={environment?.id ?? ""}
                  onChange={(e) => {
                    setEnvironment(e.target.value);
                    setCases([]);
                  }}
                >
                  {inProject?.map((e) => (
                    <option key={e.id} value={e.id}>
                      {projects.data?.find((p) => p.id === e.project_id)?.name}: {e.name}
                    </option>
                  ))}
                </select>
              </Field>
            </div>
          </Panel>
          <Panel title="Agent versions" aside={`${versions.length} selected`} flush>
            <Loaded query={agents} rows={3}>
              {(list) =>
                list.flatMap((a) =>
                  a.versions.map((v) => (
                    <Choice
                      key={v.id}
                      checked={versions.includes(v.id)}
                      onChange={() => setVersions(toggled(versions, v.id))}
                      title={`${a.name} ${v.version}`}
                      note={v.notes || a.description}
                    />
                  )),
                )
              }
            </Loaded>
          </Panel>
          <Panel
            title="Scenarios"
            aside={
              matching && (
                <button
                  type="button"
                  className="hover:underline"
                  onClick={() => setCases(cases.length === matching.length ? [] : matching.map((s) => s.version_id))}
                >
                  {cases.length === matching.length ? "Clear" : "Select all"}
                </button>
              )
            }
            flush
          >
            <Loaded query={scenarios}>
              {() =>
                matching?.map((s) => (
                  <Choice
                    key={s.version_id}
                    checked={cases.includes(s.version_id)}
                    onChange={() => setCases(toggled(cases, s.version_id))}
                    title={s.name}
                    note={s.description}
                  >
                    <span className="hidden shrink-0 text-xs text-soft sm:block">
                      {s.fault_count > 0 ? "Injects a fault" : ""}
                    </span>
                  </Choice>
                ))
              }
            </Loaded>
          </Panel>
          <Panel title="Browsers" flush>
            {BROWSERS.map((b) => {
              const offered = overview.data?.available_browsers.includes(b.id) ?? false;
              return (
                <Choice
                  key={b.id}
                  checked={browsers.includes(b.id)}
                  // The default stays selectable: its worker may just be starting.
                  disabled={!offered && b.id !== "chromium"}
                  onChange={() => setBrowsers(toggled(browsers, b.id))}
                  title={b.label}
                  note={offered ? b.note : "No connected worker offers this browser"}
                />
              );
            })}
          </Panel>
          <Panel title="Execution">
            <div className="grid gap-4 sm:grid-cols-3">
              <Field label="Repetitions" error={repeat === undefined ? "Enter 1 to 1000." : undefined}>
                <input
                  className={INPUT}
                  inputMode="numeric"
                  value={repetitions}
                  onChange={(e) => setRepetitions(e.target.value)}
                />
              </Field>
              <Field label="Sessions at a time" error={parallel === undefined ? "Enter 1 to 100." : undefined}>
                <input
                  className={INPUT}
                  inputMode="numeric"
                  value={concurrency}
                  onChange={(e) => setConcurrency(e.target.value)}
                />
              </Field>
              <Field
                label="Run budget in USD"
                hint="Optional. New sessions stop before it is exceeded."
                error={budgetMicros === undefined ? "Enter an amount like 2.50." : undefined}
              >
                <input
                  className={INPUT}
                  inputMode="decimal"
                  value={budget}
                  onChange={(e) => setBudget(e.target.value)}
                  placeholder="No limit"
                />
              </Field>
            </div>
          </Panel>
        </div>

        <aside className="lg:sticky lg:top-18">
          <Panel title="Execution plan">
            {!design || !plan.data ? (
              <p className="text-soft">
                {plan.error
                  ? errorMessage(plan.error)
                  : missing.length > 0
                    ? `Select ${missing.join(" and ")} to see the plan.`
                    : "Fix the marked fields to see the plan."}
              </p>
            ) : (
              <div className="grid gap-4" aria-live="polite">
                <div>
                  <div className="text-2xl font-semibold tracking-tight">
                    {count(plan.data.plan.total_sessions, "session")}
                  </div>
                  <div className="text-xs text-soft">
                    {plan.data.plan.agent_versions} × {plan.data.plan.scenarios} × {plan.data.plan.browsers} ×{" "}
                    {plan.data.plan.repetitions}
                  </div>
                </div>
                <dl className="grid gap-2 [&>div]:flex [&>div]:justify-between [&>div]:gap-3 [&_dt]:text-soft [&_dd]:text-right">
                  <div>
                    <dt>Duration</dt>
                    <dd>
                      {duration(plan.data.plan.min_duration_seconds * 1_000)} to{" "}
                      {duration(plan.data.plan.max_duration_seconds * 1_000)}
                    </dd>
                  </div>
                  <div>
                    <dt>
                      Cost <Estimated />
                    </dt>
                    <dd>
                      {money(plan.data.plan.min_cost_micros)} to {money(plan.data.plan.max_cost_micros)}
                    </dd>
                  </div>
                  <div>
                    <dt>Browsers at a time</dt>
                    <dd>{plan.data.plan.concurrency}</dd>
                  </div>
                  <div>
                    <dt>Model tokens</dt>
                    <dd>None</dd>
                  </div>
                </dl>
                {plan.data.exceeded_budgets.map((b) => (
                  <p key={b.scope} className="text-warn">
                    The upper estimate is over {budgetScope(b.scope)} of {money(b.limit_micros)}. Launching will need
                    approval.
                  </p>
                ))}
              </div>
            )}
            <div className="mt-4 grid gap-2 border-t pt-4">
              <Button type="submit" variant="primary" disabled={!valid || !environment || create.isPending}>
                {create.isPending ? "Creating…" : "Create experiment"}
              </Button>
              <p className="text-xs text-soft">Nothing runs until you launch it on the next page.</p>
              <InlineError error={create.error} />
            </div>
          </Panel>
        </aside>
      </form>
    </>
  );
}
