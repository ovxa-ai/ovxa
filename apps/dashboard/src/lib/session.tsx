"use client";

import { useQuery } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { api, ApiError, storedOrganization, storeOrganization, unwrap, type Schemas } from "./api";

interface SessionContext {
  user: Schemas["Me"];
  organization: Schemas["OrganizationAccess"];
  selectOrganization: (id: string) => void;
  /** `null` shows all projects. */
  projectId: string | null;
  selectProject: (id: string | null) => void;
}

const Context = createContext<SessionContext | null>(null);

export function useSession(): SessionContext {
  const value = useContext(Context);
  if (!value) throw new Error("useSession needs a SessionProvider");
  return value;
}

export function SessionProvider({
  children,
  fallback,
}: {
  children: ReactNode;
  fallback: (error: unknown, retry: () => void) => ReactNode;
}) {
  const router = useRouter();
  const me = useQuery({
    queryKey: ["me"],
    queryFn: () => unwrap(api.GET("/api/v1/auth/me")),
    staleTime: 60_000,
    retry: false,
  });
  const [selected, setSelected] = useState(storedOrganization);
  const [projectId, setProjectId] = useState<string | null>(null);
  const signedOut = me.error instanceof ApiError && me.error.status === 401;

  useEffect(() => {
    if (signedOut) router.replace("/login");
  }, [signedOut, router]);

  // A stored choice can be stale, for example after a membership was removed.
  const organization = me.data?.organizations.find((o) => o.id === selected) ?? me.data?.organizations[0];
  useEffect(() => {
    if (organization) storeOrganization(organization.id);
  }, [organization]);

  const value = useMemo<SessionContext | null>(
    () =>
      me.data && organization
        ? {
            user: me.data,
            organization,
            selectOrganization: (id) => {
              storeOrganization(id);
              setSelected(id);
              setProjectId(null);
            },
            projectId,
            selectProject: setProjectId,
          }
        : null,
    [me.data, organization, projectId],
  );
  if (!value) return fallback(signedOut ? null : me.error, () => void me.refetch());
  // Remounting on change drops every query of the previous organization.
  return (
    <Context.Provider value={value} key={organization?.id}>
      {children}
    </Context.Provider>
  );
}
