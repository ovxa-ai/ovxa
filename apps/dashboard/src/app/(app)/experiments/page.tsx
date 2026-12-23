"use client";

import { useInfiniteQuery } from "@tanstack/react-query";
import { Plus } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { Button, ButtonLink, Empty, ErrorState, LoadingRows, PageHeader, Panel, Table } from "@/components/ui";
import { StateTag } from "@/components/verdict";
import { api, unwrap } from "@/lib/api";
import { count, dateTime } from "@/lib/format";
import { useSession } from "@/lib/session";

export default function ExperimentsPage() {
  const { organization, projectId } = useSession();
  const [archived, setArchived] = useState(false);
  const query = useInfiniteQuery({
    queryKey: ["live", "experiments", projectId, archived],
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) =>
      unwrap(
        api.GET("/api/v1/experiments", {
          params: { query: { project_id: projectId ?? undefined, archived, cursor: pageParam ?? undefined } },
        }),
      ),
    getNextPageParam: (last) => last.next_cursor ?? undefined,
  });
  const experiments = query.data?.pages.flatMap((p) => p.items);
  const create = organization.can_execute && (
    <ButtonLink href="/experiments/new" variant="primary">
      <Plus size={14} aria-hidden /> New experiment
    </ButtonLink>
  );
  return (
    <>
      <PageHeader
        title="Experiments"
        description="A fixed design of agents, scenarios and browsers that can be run again at any time."
        actions={create}
      />
      <label className="mb-3 flex w-fit items-center gap-2 text-soft">
        <input type="checkbox" checked={archived} onChange={(e) => setArchived(e.target.checked)} /> Show archived
      </label>
      <Panel flush>
        {query.error && !experiments ? (
          <ErrorState error={query.error} retry={() => void query.refetch()} />
        ) : !experiments ? (
          <LoadingRows />
        ) : experiments.length === 0 ? (
          <Empty title="No experiments yet" action={create}>
            Choose agents and scenarios, and OVXA runs them in a real browser and checks the result in the backend.
          </Empty>
        ) : (
          <Table>
            <thead>
              <tr>
                <th>Name</th>
                <th>Project</th>
                <th>Design</th>
                <th>Last run</th>
                <th>Created</th>
              </tr>
            </thead>
            <tbody>
              {experiments.map((e) => (
                <tr key={e.id} className="hover:bg-raised/50">
                  <td>
                    <Link href={`/experiments/${e.id}`} className="font-medium hover:underline">
                      {e.name}
                    </Link>
                    {e.archived_at && <span className="ml-2 text-xs text-soft">Archived</span>}
                    <div className="text-xs text-soft">{count(e.run_count, "run")}</div>
                  </td>
                  <td>{e.project_name}</td>
                  <td className="text-soft">
                    {count(e.agent_count, "agent version")}, {count(e.scenario_count, "scenario")},{" "}
                    {count(e.repetitions, "repetition")}
                  </td>
                  <td>
                    {e.last_run_state ? (
                      <StateTag state={e.last_run_state} />
                    ) : (
                      <span className="text-soft">Never run</span>
                    )}
                  </td>
                  <td className="whitespace-nowrap text-soft">{dateTime(e.created_at)}</td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Panel>
      {query.hasNextPage && (
        <Button className="mt-3" disabled={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()}>
          Load more
        </Button>
      )}
    </>
  );
}
