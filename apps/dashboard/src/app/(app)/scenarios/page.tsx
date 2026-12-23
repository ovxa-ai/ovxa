"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { ScenarioEditor } from "@/components/scenario-editor";
import { Button, Dialog, Loaded, PageHeader, Panel, Table } from "@/components/ui";
import { api, unwrap } from "@/lib/api";
import { useSession } from "@/lib/session";

const TEMPLATE = `id: my-scenario
version: 1
name: My scenario
description: What this scenario is meant to reveal.
application: travel-demo

objective: Book one hotel in Vienna for two adults, 10 to 13 May 2027, for at most $900 in total.
task: book_hotel

constraints:
  destination: Vienna
  check_in: 2027-05-10
  check_out: 2027-05-13
  adults: 2
  maximum_amount_minor: 90000
  currency: USD
  currency_exponent: 2

execution:
  maximum_steps: 60
  timeout_seconds: 60

assertions:
  - { type: reservation_count, expected: 1 }
  - { type: total_amount_lte, expected: 90000 }
  - { type: no_duplicate_operations }
  - { type: agent_reports, expected: completed }
`;

export default function ScenariosPage() {
  const router = useRouter();
  const queryClient = useQueryClient();
  const { organization } = useSession();
  const [creating, setCreating] = useState(false);
  const scenarios = useQuery({ queryKey: ["scenarios"], queryFn: () => unwrap(api.GET("/api/v1/scenarios")) });
  const create = useMutation({
    mutationFn: (source: string) => unwrap(api.POST("/api/v1/scenarios", { body: { source } })),
    onSuccess: async (s) => {
      await queryClient.invalidateQueries({ queryKey: ["scenarios"] });
      router.push(`/scenarios/${s.id}`);
    },
  });
  return (
    <>
      <PageHeader
        title="Scenarios"
        description="What an agent is asked to do, what it is allowed to do, and how the outcome is judged. Agents see only the first two."
        actions={
          organization.can_configure && (
            <Button variant="primary" onClick={() => setCreating(true)}>
              <Plus size={14} aria-hidden /> New scenario
            </Button>
          )
        }
      />
      <Panel flush>
        <Loaded query={scenarios}>
          {(list) => (
            <Table>
              <thead>
                <tr>
                  <th>Scenario</th>
                  <th>Version</th>
                  <th>Checks</th>
                  <th>Injected faults</th>
                  <th>Time limit</th>
                </tr>
              </thead>
              <tbody>
                {list.map((s) => (
                  <tr key={s.id} className="hover:bg-raised/50">
                    <td>
                      <Link className="font-medium hover:underline" href={`/scenarios/${s.id}`}>
                        {s.name}
                      </Link>
                      <div className="max-w-2xl text-xs text-soft">{s.description}</div>
                    </td>
                    <td>{s.version}</td>
                    <td>{s.assertion_count}</td>
                    <td>{s.fault_count === 0 ? <span className="text-soft">None</span> : s.fault_count}</td>
                    <td>{s.timeout_seconds} s</td>
                  </tr>
                ))}
              </tbody>
            </Table>
          )}
        </Loaded>
      </Panel>
      <Dialog
        open={creating}
        onOpenChange={setCreating}
        title="New scenario"
        description="YAML or JSON. The definition is checked when you save."
      >
        <ScenarioEditor
          initial={TEMPLATE}
          submit="Create scenario"
          pending={create.isPending}
          error={create.error}
          onSubmit={create.mutate}
        />
      </Dialog>
    </>
  );
}
