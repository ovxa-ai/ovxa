"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import {
  Button,
  cx,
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
  Table,
} from "@/components/ui";
import { api, unwrap, type Schemas } from "@/lib/api";
import { count, dateTime, duration, money, parseDollars } from "@/lib/format";
import { useSession } from "@/lib/session";

export default function CostsPage() {
  const [days, setDays] = useState(30);
  const costs = useQuery({
    queryKey: ["live", "costs", days],
    queryFn: () => unwrap(api.GET("/api/v1/costs", { params: { query: { days } } })),
  });
  const budget = useQuery({ queryKey: ["live", "budget"], queryFn: () => unwrap(api.GET("/api/v1/budgets")) });
  return (
    <>
      <PageHeader
        title="Costs"
        description={costs.data?.basis}
        actions={
          <select
            aria-label="Period"
            className={`${INPUT} w-auto`}
            value={days}
            onChange={(e) => setDays(Number(e.target.value))}
          >
            {[7, 30, 90].map((d) => (
              <option key={d} value={d}>
                Last {d} days
              </option>
            ))}
          </select>
        }
      />
      <div className="grid gap-5">
        <Loaded query={costs}>
          {(c) => (
            <>
              <StatRow className="grid-cols-2 lg:grid-cols-4">
                <Stat
                  label="Total"
                  value={
                    <>
                      {money(c.total_micros)}
                      <Estimated />
                    </>
                  }
                  note={count(c.sessions, "session")}
                />
                <Stat
                  label="Per verified success"
                  value={
                    c.micros_per_verified_success == null ? (
                      "No data"
                    ) : (
                      <>
                        {money(c.micros_per_verified_success)}
                        <Estimated />
                      </>
                    )
                  }
                  note={`${c.verified_successes} verified`}
                />
                <Stat
                  label="Billable browser time"
                  value={duration(c.billed_seconds * 1_000)}
                  note="One-minute minimum per session"
                />
                <Stat label="Model tokens" value="None" note="No agent uses a model yet" />
              </StatRow>
              <Loaded query={budget} rows={2}>
                {(b) => <BudgetPanel key={String(b.monthly_limit_micros)} budget={b} />}
              </Loaded>
              <div className="grid items-start gap-5 xl:grid-cols-2">
                <Groups title="By agent version" groups={c.by_agent} />
                <Groups title="By scenario" groups={c.by_scenario} />
              </div>
              <Panel title="Price catalog" flush>
                <Table>
                  <thead>
                    <tr>
                      <th>Service</th>
                      <th>Unit</th>
                      <th>Region</th>
                      <th>Price</th>
                      <th>Checked</th>
                      <th>Source</th>
                    </tr>
                  </thead>
                  <tbody>
                    {c.prices.map((p) => (
                      <tr key={`${p.unit}${p.effective_date}`}>
                        <td>
                          {p.provider.toUpperCase()} {p.service}
                        </td>
                        <td>{p.unit === "vcpu_second" ? "vCPU second" : "GB second"}</td>
                        <td>{p.region}</td>
                        <td className="font-mono text-xs">
                          {(p.unit_price_pico / 1e12).toFixed(9)} {p.currency}
                        </td>
                        <td>{p.effective_date}</td>
                        <td>
                          <a
                            className="underline underline-offset-2"
                            href={p.source_url}
                            target="_blank"
                            rel="noreferrer"
                          >
                            AWS pricing page
                          </a>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </Table>
              </Panel>
            </>
          )}
        </Loaded>
      </div>
    </>
  );
}

const ALERTS = [100, 90, 75, 50];

function BudgetPanel({ budget }: { budget: Schemas["Budget"] }) {
  const { organization } = useSession();
  const queryClient = useQueryClient();
  const limit = budget.monthly_limit_micros;
  const [text, setText] = useState(limit == null ? "" : String(limit / 1_000_000));
  const parsed = text.trim() === "" ? null : parseDollars(text);
  const save = useMutation({
    mutationFn: () => unwrap(api.PUT("/api/v1/budgets", { body: { monthly_limit_micros: parsed ?? null } })),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["live"] }),
  });
  const used = limit ? (budget.spent_micros / limit) * 100 : 0;
  const reached = limit ? ALERTS.find((a) => used >= a) : undefined;
  return (
    <Panel title="Monthly budget" aside={`Since ${dateTime(budget.period_start)}`}>
      <div className="grid items-end gap-x-10 gap-y-4 md:grid-cols-[1fr_auto]">
        <div className="grid gap-2">
          <p>
            {money(budget.spent_micros)}
            <Estimated />{" "}
            {limit == null ? "spent this month. There is no limit." : `of ${money(limit)} used (${used.toFixed(0)}%).`}
            {reached && (
              <span className={cx("ml-2", reached >= 90 ? "text-critical" : "text-warn")}>
                Passed {reached}% of the budget.
              </span>
            )}
          </p>
          {limit != null && (
            <div
              role="meter"
              aria-label="Budget used"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.min(100, Math.round(used))}
              className="h-2 overflow-hidden rounded-full bg-raised"
            >
              <div
                className={cx("h-full rounded-full", used >= 90 ? "bg-critical" : used >= 75 ? "bg-warn" : "bg-info")}
                style={{ width: `${Math.min(100, used)}%` }}
              />
            </div>
          )}
          <p className="text-xs text-soft">
            No session starts if it could push spending over the limit, unless an owner approved the run.
          </p>
        </div>
        {organization.can_administer && (
          <form
            className="flex items-end gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              if (parsed !== undefined) save.mutate();
            }}
          >
            <Field label="Limit in USD" error={parsed === undefined ? "Enter an amount like 25." : undefined}>
              <input
                className={INPUT}
                inputMode="decimal"
                placeholder="No limit"
                value={text}
                onChange={(e) => setText(e.target.value)}
              />
            </Field>
            <Button type="submit" disabled={save.isPending || parsed === undefined || parsed === (limit ?? null)}>
              Save
            </Button>
          </form>
        )}
        <InlineError error={save.error} />
      </div>
    </Panel>
  );
}

const Groups = ({ title, groups }: { title: string; groups: Schemas["CostGroup"][] }) => (
  <Panel title={title} aside="Estimated" flush>
    {groups.length === 0 ? (
      <Empty title="No sessions in this period" />
    ) : (
      <Table>
        <thead>
          <tr>
            <th>Name</th>
            <th>Sessions</th>
            <th>Cost</th>
            <th>Per verified success</th>
          </tr>
        </thead>
        <tbody>
          {groups.map((g) => (
            <tr key={g.id}>
              <td>{g.name}</td>
              <td>{g.sessions}</td>
              <td>{money(g.cost_micros)}</td>
              <td>
                {g.verified_successes === 0 ? (
                  <span className="text-soft">None verified</span>
                ) : (
                  money(g.cost_micros / g.verified_successes)
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </Table>
    )}
  </Panel>
);
