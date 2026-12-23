"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useParams } from "next/navigation";
import { useState } from "react";
import { ScenarioEditor } from "@/components/scenario-editor";
import { Button, Dialog, INPUT, Loaded, PageHeader, Panel, Table } from "@/components/ui";
import { check } from "@/components/verdict";
import { api, unwrap } from "@/lib/api";
import { minorUnits, words } from "@/lib/format";
import { useSession } from "@/lib/session";

const readable = (value: unknown): string =>
  typeof value === "string"
    ? value.replaceAll("_", " ")
    : Array.isArray(value)
      ? value.map(readable).join(", ") || "None"
      : String(value);

export default function ScenarioPage() {
  const { id } = useParams<{ id: string }>();
  const params = { path: { id } };
  const { organization } = useSession();
  const queryClient = useQueryClient();
  const [selected, setSelected] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const scenario = useQuery({
    queryKey: ["scenario", id],
    queryFn: () => unwrap(api.GET("/api/v1/scenarios/{id}", { params })),
  });
  const save = useMutation({
    mutationFn: (source: string) => unwrap(api.POST("/api/v1/scenarios/{id}/versions", { params, body: { source } })),
    onSuccess: async (next) => {
      queryClient.setQueryData(["scenario", id], next);
      await queryClient.invalidateQueries({ queryKey: ["scenarios"] });
      setSelected(null);
      setEditing(false);
    },
  });
  return (
    <Loaded query={scenario}>
      {(s) => {
        const version = s.versions.find((v) => v.id === selected) ?? s.versions[0]!;
        const d = version.definition;
        const c = d.constraints;
        const constraints = Object.entries(c).filter(
          ([k, v]) => v != null && !["currency", "currency_exponent"].includes(k),
        );
        return (
          <>
            <PageHeader
              title={version.name}
              description={d.description}
              actions={
                <>
                  <select
                    aria-label="Version"
                    className={`${INPUT} w-auto`}
                    value={version.id}
                    onChange={(e) => setSelected(e.target.value)}
                  >
                    {s.versions.map((v) => (
                      <option key={v.id} value={v.id}>
                        Version {v.version}
                      </option>
                    ))}
                  </select>
                  {organization.can_configure && (
                    <Button variant="primary" onClick={() => setEditing(true)}>
                      New version
                    </Button>
                  )}
                </>
              }
            />
            <div className="grid gap-5 lg:grid-cols-2">
              <Panel title="Given to the agent">
                <p className="mb-4 text-base">{d.objective}</p>
                <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-1.5">
                  {constraints.map(([key, value]) => (
                    <div key={key} className="contents">
                      <dt className="text-soft">{key === "maximum_amount_minor" ? "Maximum amount" : words(key)}</dt>
                      <dd>
                        {key === "maximum_amount_minor"
                          ? minorUnits(Number(value), c.currency ?? "USD")
                          : value === true
                            ? "Required"
                            : String(value)}
                      </dd>
                    </div>
                  ))}
                </dl>
              </Panel>
              <Panel title="Hidden from the agent">
                <h3 className="font-medium">Starting state and faults</h3>
                <ul className="mt-1 mb-4 grid gap-1 text-soft">
                  {(d.fixture?.reservations ?? []).map((r) => (
                    <li key={r.reference}>
                      Existing reservation <span className="font-mono text-xs text-ink">{r.reference}</span>
                    </li>
                  ))}
                  {(d.fixture?.faults ?? []).map((f, i) => {
                    const { type, ...rest } = f;
                    return (
                      <li key={i}>
                        <span className="text-ink">{words(type)}</span>{" "}
                        {Object.entries(rest)
                          .map(([k, v]) => `${words(k).toLowerCase()} ${v}`)
                          .join(", ")}
                      </li>
                    );
                  })}
                  {!d.fixture?.reservations?.length && !d.fixture?.faults?.length && (
                    <li>None. The application behaves normally.</li>
                  )}
                </ul>
                <h3 className="font-medium">Limits</h3>
                <p className="mt-1 text-soft">
                  {d.execution.maximum_steps} steps and {d.execution.timeout_seconds} seconds.
                </p>
              </Panel>
              <Panel title="Checks" aside="Evaluated against the backend" className="lg:col-span-2" flush>
                <Table>
                  <thead>
                    <tr>
                      <th>Check</th>
                      <th>Expected</th>
                      <th>Weight</th>
                      <th>Required</th>
                    </tr>
                  </thead>
                  <tbody>
                    {d.assertions.map((a, i) => (
                      <tr key={i}>
                        <td>
                          {check(a.type)}
                          {"reference" in a && <span className="ml-2 font-mono text-xs text-soft">{a.reference}</span>}
                        </td>
                        <td>
                          {"expected" in a ? (
                            a.type === "total_amount_lte" ? (
                              minorUnits(a.expected, c.currency ?? "USD")
                            ) : (
                              readable(a.expected)
                            )
                          ) : (
                            <span className="text-soft">Always applies</span>
                          )}
                        </td>
                        <td>{a.weight ?? 1}</td>
                        <td>{a.required === false ? "No" : "Yes"}</td>
                      </tr>
                    ))}
                  </tbody>
                </Table>
              </Panel>
            </div>
            <Dialog
              open={editing}
              onOpenChange={setEditing}
              title={`Version ${s.versions[0]!.version + 1} of ${s.slug}`}
              description="Existing versions and their results stay as they are."
            >
              <ScenarioEditor
                initial={JSON.stringify({ ...s.versions[0]!.definition, version: s.versions[0]!.version + 1 }, null, 2)}
                submit="Save version"
                pending={save.isPending}
                error={save.error}
                onSubmit={save.mutate}
              />
            </Dialog>
          </>
        );
      }}
    </Loaded>
  );
}
