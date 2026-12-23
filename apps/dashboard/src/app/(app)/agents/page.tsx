"use client";

import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { Loaded, PageHeader, Panel, Table } from "@/components/ui";
import { Rate } from "@/components/verdict";
import { api, unwrap } from "@/lib/api";
import { count, dateTime, duration } from "@/lib/format";

export default function AgentsPage() {
  const agents = useQuery({ queryKey: ["live", "agents"], queryFn: () => unwrap(api.GET("/api/v1/agents")) });
  return (
    <>
      <PageHeader
        title="Agents"
        description="These agents are deterministic programs built by OVXA to exercise the lab. None is a commercial product, and none uses an AI model yet."
      />
      <Panel flush>
        <Loaded query={agents}>
          {(list) => (
            <Table>
              <thead>
                <tr>
                  <th>Agent</th>
                  <th>Newest version</th>
                  <th>Verified success</th>
                  <th>Median duration</th>
                  <th>Last evaluated</th>
                </tr>
              </thead>
              <tbody>
                {list.map((a) => {
                  const newest = a.versions.at(-1);
                  return (
                    <tr key={a.id} className="hover:bg-raised/50">
                      <td>
                        <Link className="font-medium hover:underline" href={`/agents/${a.id}`}>
                          {a.name}
                        </Link>
                        <div className="max-w-md text-xs text-soft">{a.description}</div>
                      </td>
                      <td>
                        {newest?.version}
                        <div className="text-xs text-soft">{count(a.versions.length, "version")}</div>
                      </td>
                      <td>{newest && <Rate label="Verified success" value={newest.metrics.verified_success} />}</td>
                      <td>{duration(newest?.metrics.median_duration_ms)}</td>
                      <td className="whitespace-nowrap text-soft">
                        {newest?.last_observed_at ? dateTime(newest.last_observed_at) : "Never"}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </Table>
          )}
        </Loaded>
      </Panel>
    </>
  );
}
