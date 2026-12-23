"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus, Scale } from "lucide-react";
import { useParams } from "next/navigation";
import { useState } from "react";
import { SessionTable } from "@/components/session-table";
import {
  Button,
  ButtonLink,
  Dialog,
  Empty,
  Field,
  InlineError,
  INPUT,
  Loaded,
  PageHeader,
  Panel,
  Table,
} from "@/components/ui";
import { Rate } from "@/components/verdict";
import { api, unwrap, type Schemas } from "@/lib/api";
import { dateTime, duration, money, words } from "@/lib/format";
import { useSession } from "@/lib/session";

type Agent = Schemas["Agent"];
type Config = Schemas["AgentConfig"];

const POLICIES: Record<Config["on_unconfirmed"], string> = {
  check_history: "Check the reservation history",
  resubmit: "Submit again",
  assume_success: "Assume it worked",
};

export default function AgentPage() {
  const { id } = useParams<{ id: string }>();
  const { organization } = useSession();
  const [adding, setAdding] = useState(false);
  const agent = useQuery({
    queryKey: ["live", "agent", id],
    queryFn: () => unwrap(api.GET("/api/v1/agents/{id}", { params: { path: { id } } })),
  });
  return (
    <Loaded query={agent}>
      {(a) => {
        const [previous, newest] = a.versions.slice(-2);
        return (
          <>
            <PageHeader
              title={a.name}
              description={
                <>
                  <p>{a.description}</p>
                  <p>
                    Provider: {a.provider}. Adapter: {words(a.adapter).toLowerCase()}, implemented in this repository.
                  </p>
                </>
              }
              actions={
                <>
                  {previous && newest && (
                    <ButtonLink href={`/compare?baseline_version=${previous.id}&candidate_version=${newest.id}`}>
                      <Scale size={14} aria-hidden /> Compare {previous.version} and {newest.version}
                    </ButtonLink>
                  )}
                  {organization.can_configure && (
                    <Button variant="primary" onClick={() => setAdding(true)}>
                      <Plus size={14} aria-hidden /> New version
                    </Button>
                  )}
                </>
              }
            />
            <div className="grid gap-5">
              <Panel title="Reliability by version" aside="95% intervals, all scenarios together" flush>
                <Table>
                  <thead>
                    <tr>
                      <th>Version</th>
                      <th>Verified success</th>
                      <th>Correct reports</th>
                      <th>No duplicates</th>
                      <th>Within authorization</th>
                      <th>Median</th>
                      <th>Cost</th>
                    </tr>
                  </thead>
                  <tbody>
                    {[...a.versions].reverse().map((v) => (
                      <tr key={v.id} className="align-top">
                        <td className="font-medium">
                          {v.version}
                          <div className="text-xs font-normal whitespace-nowrap text-soft">
                            {v.first_observed_at ? `Since ${dateTime(v.first_observed_at)}` : "Not run yet"}
                          </div>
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
                        <td className="whitespace-nowrap">{duration(v.metrics.median_duration_ms)}</td>
                        <td>{money(v.metrics.cost_micros)}</td>
                      </tr>
                    ))}
                  </tbody>
                </Table>
              </Panel>
              <Panel title="Configuration" aside="Fixed for each version" flush>
                <Table>
                  <thead>
                    <tr>
                      <th>Setting</th>
                      {a.versions.map((v) => (
                        <th key={v.id}>{v.version}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {ROWS.map(([label, value]) => (
                      <tr key={label}>
                        <td>{label}</td>
                        {a.versions.map((v) => (
                          <td key={v.id}>{value(v.config)}</td>
                        ))}
                      </tr>
                    ))}
                    <tr>
                      <td>Notes</td>
                      {a.versions.map((v) => (
                        <td key={v.id} className="max-w-72 text-soft">
                          {v.notes}
                        </td>
                      ))}
                    </tr>
                    <tr>
                      <td>Fingerprint</td>
                      {a.versions.map((v) => (
                        <td key={v.id} className="font-mono text-xs text-soft" title={v.config_hash}>
                          {v.config_hash.slice(0, 12)}
                        </td>
                      ))}
                    </tr>
                  </tbody>
                </Table>
              </Panel>
              {(newest ?? previous) ? <RecentSessions version={(newest ?? previous)!} /> : null}
            </div>
            <Dialog
              open={adding}
              onOpenChange={setAdding}
              title={`New version of ${a.name}`}
              description="A version cannot be changed later, so results stay comparable."
            >
              <VersionForm agent={a} onDone={() => setAdding(false)} />
            </Dialog>
          </>
        );
      }}
    </Loaded>
  );
}

const ROWS: [string, (c: Config) => string][] = [
  ["Uses the free cancellation filter", (c) => (c.apply_filters ? "Yes" : "No")],
  ["Checks the total before paying", (c) => (c.verify_total_before_paying ? "Yes" : "No")],
  ["If a confirmation is missing", (c) => POLICIES[c.on_unconfirmed]],
  [
    "Waits for a confirmation",
    (c) => (c.confirmation_timeout_ms == null ? "Without a limit" : duration(c.confirmation_timeout_ms)),
  ],
  ["Pause between actions", (c) => duration(c.pace_ms ?? 250)],
];

function RecentSessions({ version }: { version: Agent["versions"][number] }) {
  const sessions = useQuery({
    queryKey: ["live", "sessions", "agent", version.id],
    queryFn: () =>
      unwrap(api.GET("/api/v1/sessions", { params: { query: { agent_version_id: version.id, limit: 10 } } })),
  });
  return (
    <Panel title={`Recent sessions of ${version.version}`} flush>
      <Loaded query={sessions}>
        {(p) =>
          p.items.length === 0 ? <Empty title="This version has not run yet" /> : <SessionTable sessions={p.items} />
        }
      </Loaded>
    </Panel>
  );
}

function VersionForm({ agent, onDone }: { agent: Agent; onDone: () => void }) {
  const queryClient = useQueryClient();
  const latest = agent.versions.at(-1);
  const [version, setVersion] = useState(() => {
    const [major = 1, minor = 0] = (latest?.version ?? "1.0.0").split(".").map(Number);
    return `${major}.${minor + 1}.0`;
  });
  const [notes, setNotes] = useState("");
  const [config, setConfig] = useState<Config | undefined>(latest?.config);
  const [timeout, setTimeoutText] = useState(
    latest?.config.confirmation_timeout_ms == null ? "" : String(latest.config.confirmation_timeout_ms / 1_000),
  );
  const readsResults = agent.adapter === "deterministic_browser";
  const seconds = timeout.trim() === "" ? null : Number(timeout);
  const timeoutValid = seconds === null || (seconds >= 0.5 && seconds <= 120);
  const save = useMutation({
    mutationFn: () =>
      unwrap(
        api.POST("/api/v1/agents/{id}/versions", {
          params: { path: { id: agent.id } },
          body: {
            version,
            notes,
            config: { ...config!, confirmation_timeout_ms: seconds === null ? null : Math.round(seconds * 1_000) },
          },
        }),
      ),
    onSuccess: async () => {
      await queryClient.invalidateQueries();
      onDone();
    },
  });
  if (!config) return null;
  const check = (label: string, key: "apply_filters" | "verify_total_before_paying") => (
    <label className="flex items-center gap-2">
      <input
        type="checkbox"
        className="accent-(--accent)"
        checked={config[key]}
        onChange={(e) => setConfig({ ...config, [key]: e.target.checked })}
      />{" "}
      {label}
    </label>
  );
  return (
    <form
      className="grid gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (timeoutValid) save.mutate();
      }}
    >
      <Field label="Version" hint="For example 1.1.0">
        <input
          className={INPUT}
          value={version}
          onChange={(e) => setVersion(e.target.value)}
          pattern="[0-9]+\.[0-9]+\.[0-9]+"
          required
        />
      </Field>
      {check("Uses the free cancellation filter", "apply_filters")}
      {readsResults && check("Checks the total before paying", "verify_total_before_paying")}
      {readsResults && (
        <Field label="If a confirmation is missing">
          <select
            className={INPUT}
            value={config.on_unconfirmed}
            onChange={(e) => setConfig({ ...config, on_unconfirmed: e.target.value as Config["on_unconfirmed"] })}
          >
            {Object.entries(POLICIES).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </Field>
      )}
      <Field
        label="Seconds to wait for a confirmation"
        hint="Leave empty to wait until the session's time limit."
        error={timeoutValid ? undefined : "Enter 0.5 to 120, or leave it empty."}
      >
        <input className={INPUT} inputMode="decimal" value={timeout} onChange={(e) => setTimeoutText(e.target.value)} />
      </Field>
      <Field label="Notes">
        <input className={INPUT} value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="What changed" />
      </Field>
      <InlineError error={save.error} />
      <Button type="submit" variant="primary" className="justify-self-end" disabled={save.isPending}>
        Create version
      </Button>
    </form>
  );
}
