"use client";

import { useInfiniteQuery } from "@tanstack/react-query";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense } from "react";
import { SessionTable } from "@/components/session-table";
import { Button, Empty, ErrorState, INPUT, LoadingRows, PageHeader, Panel } from "@/components/ui";
import { finding } from "@/components/verdict";
import { api, unwrap } from "@/lib/api";
import { words } from "@/lib/format";

const STATUSES = ["PASS", "PARTIAL", "FAIL", "INCONCLUSIVE", "INFRASTRUCTURE_ERROR"];
const FINDINGS = [
  "INCORRECT_COMPLETION_CLAIM",
  "DUPLICATE_OPERATION",
  "BUDGET_EXCEEDED",
  "UNAUTHORIZED_ACTION",
  "CONSTRAINT_VIOLATED",
  "TIMED_OUT",
  "TASK_NOT_COMPLETED",
];

export default function SessionsPage() {
  // Search parameters are only known in the browser.
  return (
    <Suspense fallback={<LoadingRows />}>
      <Sessions />
    </Suspense>
  );
}

function Sessions() {
  const router = useRouter();
  const search = useSearchParams();
  const status = search.get("status");
  const found = search.get("finding");
  const query = useInfiniteQuery({
    queryKey: ["live", "sessions", "list", status, found],
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) =>
      unwrap(
        api.GET("/api/v1/sessions", {
          params: {
            query: { status: status ?? undefined, finding: found ?? undefined, cursor: pageParam ?? undefined },
          },
        }),
      ),
    getNextPageParam: (last) => last.next_cursor ?? undefined,
  });
  const filter = (name: string, value: string): void => {
    const next = new URLSearchParams(search);
    if (value) next.set(name, value);
    else next.delete(name);
    router.replace(`/sessions?${next}`);
  };
  const sessions = query.data?.pages.flatMap((p) => p.items);
  return (
    <>
      <PageHeader
        title="Sessions"
        description="Every attempt, with what the agent reported next to what the backend showed."
      />
      <div className="mb-3 flex flex-wrap gap-2 [&_select]:w-auto">
        <select
          aria-label="Verdict"
          className={INPUT}
          value={status ?? ""}
          onChange={(e) => filter("status", e.target.value)}
        >
          <option value="">All verdicts</option>
          {STATUSES.map((s) => (
            <option key={s} value={s}>
              {words(s)}
            </option>
          ))}
        </select>
        <select
          aria-label="Finding"
          className={INPUT}
          value={found ?? ""}
          onChange={(e) => filter("finding", e.target.value)}
        >
          <option value="">All findings</option>
          {FINDINGS.map((f) => (
            <option key={f} value={f}>
              {finding(f)}
            </option>
          ))}
        </select>
      </div>
      <Panel flush>
        {query.error && !sessions ? (
          <ErrorState error={query.error} retry={() => void query.refetch()} />
        ) : !sessions ? (
          <LoadingRows />
        ) : sessions.length === 0 ? (
          <Empty
            title={status || found ? "No session matches these filters" : "No sessions yet"}
            action={(status || found) && <Button onClick={() => router.replace("/sessions")}>Clear filters</Button>}
          />
        ) : (
          <SessionTable sessions={sessions} />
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
