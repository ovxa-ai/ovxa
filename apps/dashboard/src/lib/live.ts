"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";

const REFRESH_MS = 700;

/**
 * Keeps queries current. The stream only says that something changed; the data
 * is fetched through the normal API. Refreshes are throttled, because a busy
 * run changes many times per second.
 */
export function useLiveUpdates(organizationId: string): boolean {
  const queryClient = useQueryClient();
  const [connected, setConnected] = useState(false);
  useEffect(() => {
    const source = new EventSource(`/api/v1/stream/events?organization=${organizationId}`);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = (): void => {
      timer ??= setTimeout(() => {
        timer = undefined;
        void queryClient.invalidateQueries({ predicate: (q) => q.queryKey[0] === "live" });
      }, REFRESH_MS);
    };
    source.addEventListener("change", refresh);
    source.addEventListener("resync", refresh);
    source.onopen = () => setConnected(true);
    source.onerror = () => setConnected(false);
    return () => {
      clearTimeout(timer);
      source.close();
    };
  }, [organizationId, queryClient]);
  return connected;
}
