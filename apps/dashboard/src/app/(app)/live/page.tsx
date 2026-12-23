"use client";

import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { useEffect, useState } from "react";
import { ButtonLink, Empty, Loaded, PageHeader, Skeleton } from "@/components/ui";
import { StateTag } from "@/components/verdict";
import { api, unwrap, type Schemas } from "@/lib/api";
import { count, duration, words } from "@/lib/format";
import { useSession } from "@/lib/session";

function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

export default function LivePage() {
  const { organization } = useSession();
  const now = useNow();
  const sessions = useQuery({
    queryKey: ["live", "sessions", "active"],
    queryFn: () => unwrap(api.GET("/api/v1/sessions", { params: { query: { active: true, limit: 60 } } })),
    refetchInterval: 5_000,
  });
  return (
    <>
      <PageHeader
        title="Live sessions"
        description="Browsers that are running now. Each picture is the newest screenshot, taken after every action."
      />
      <Loaded query={sessions}>
        {(page) =>
          page.items.length === 0 ? (
            <div className="rounded-lg border bg-surface">
              <Empty
                title="Nothing is running"
                action={organization.can_execute && <ButtonLink href="/experiments">Open experiments</ButtonLink>}
              >
                Launch an experiment and its sessions appear here while they run.
              </Empty>
            </div>
          ) : (
            <>
              <p className="mb-3 text-soft" role="status">
                {count(page.items.length, "session")} running
              </p>
              <ul className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
                {page.items.map((s) => (
                  <LiveSession key={s.id} session={s} now={now} />
                ))}
              </ul>
            </>
          )
        }
      </Loaded>
    </>
  );
}

function LiveSession({ session: s, now }: { session: Schemas["SessionSummary"]; now: number }) {
  const elapsed = s.started_at ? Math.max(0, now - Date.parse(s.started_at)) : 0;
  const share = Math.min(100, (elapsed / (s.timeout_seconds * 1_000)) * 100);
  return (
    <li className="overflow-hidden rounded-lg border bg-surface">
      <Link href={`/sessions/${s.id}`} className="block">
        <div className="relative aspect-[8/5] border-b bg-raised">
          {s.preview_url ? (
            // A signed, short-lived link; the image optimizer must not cache it.
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={s.preview_url}
              alt={`Browser of ${s.agent_name} in ${s.scenario_name}`}
              className="size-full object-cover object-top"
            />
          ) : (
            <Skeleton className="size-full rounded-none" />
          )}
          <div className="absolute inset-x-0 bottom-0 h-1 bg-black/30" title="Share of the time limit used">
            <div className="h-full bg-info" style={{ width: `${share}%` }} />
          </div>
        </div>
        <div className="grid gap-1 px-4 py-3">
          <div className="flex justify-between gap-3">
            <span className="truncate font-medium">{s.scenario_name}</span>
            <StateTag state={s.state} />
          </div>
          <div className="truncate text-soft">
            {s.agent_name} {s.agent_version}, {s.browser}
          </div>
          <div className="flex justify-between gap-3 text-xs text-soft tabular-nums">
            <span className="truncate">
              {s.current_step ? `Step ${s.steps}: ${words(s.current_step)}` : "Starting"}
            </span>
            <span className="shrink-0">
              {duration(elapsed)} of {s.timeout_seconds} s
            </span>
          </div>
        </div>
      </Link>
    </li>
  );
}
