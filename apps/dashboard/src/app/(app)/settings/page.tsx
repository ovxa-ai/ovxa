"use client";

import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type SubmitEvent } from "react";
import {
  Button,
  Dialog,
  Empty,
  Field,
  InlineError,
  INPUT,
  Loaded,
  LoadingRows,
  PageHeader,
  Panel,
  Table,
} from "@/components/ui";
import { text } from "@/lib/form";
import { api, unwrap } from "@/lib/api";
import { dateTime, words } from "@/lib/format";
import { useSession } from "@/lib/session";

export default function SettingsPage() {
  const { organization } = useSession();
  return (
    <>
      <PageHeader
        title="Settings"
        description={`${organization.name}. Your role is ${words(organization.role).toLowerCase()}.`}
      />
      <div className="grid gap-5">
        <Projects />
        <Members />
        {organization.can_administer && <ApiKeys />}
        {organization.can_administer && <AuditLog />}
      </div>
    </>
  );
}

function Projects() {
  const { organization } = useSession();
  const queryClient = useQueryClient();
  const [creating, setCreating] = useState(false);
  const projects = useQuery({ queryKey: ["projects"], queryFn: () => unwrap(api.GET("/api/v1/projects")) });
  const environments = useQuery({ queryKey: ["environments"], queryFn: () => unwrap(api.GET("/api/v1/environments")) });
  const create = useMutation({
    mutationFn: (body: { name: string; description: string }) => unwrap(api.POST("/api/v1/projects", { body })),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        predicate: (q) => ["projects", "environments"].includes(String(q.queryKey[0])),
      });
      setCreating(false);
    },
  });
  const submit = (event: SubmitEvent<HTMLFormElement>): void => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    create.mutate({ name: text(form, "name"), description: text(form, "description") });
  };
  return (
    <Panel
      title="Projects"
      aside={
        organization.can_configure && (
          <Button className="h-7" onClick={() => setCreating(true)}>
            New project
          </Button>
        )
      }
      flush
    >
      <Loaded query={projects} rows={2}>
        {(list) => (
          <Table>
            <thead>
              <tr>
                <th>Name</th>
                <th>Environments</th>
                <th>Experiments</th>
                <th>Created</th>
              </tr>
            </thead>
            <tbody>
              {list.map((p) => (
                <tr key={p.id}>
                  <td className="font-medium">
                    {p.name}
                    <div className="text-xs font-normal text-soft">{p.description}</div>
                  </td>
                  <td>
                    {environments.data
                      ?.filter((e) => e.project_id === p.id)
                      .map((e) => e.name)
                      .join(", ")}
                  </td>
                  <td>{p.experiment_count}</td>
                  <td className="text-soft">{dateTime(p.created_at)}</td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Loaded>
      <Dialog
        open={creating}
        onOpenChange={setCreating}
        title="New project"
        description="It gets an environment for each synthetic application on this server."
      >
        <form className="grid gap-4" onSubmit={submit}>
          <Field label="Name">
            <input className={INPUT} name="name" maxLength={120} required />
          </Field>
          <Field label="Description">
            <input className={INPUT} name="description" />
          </Field>
          <InlineError error={create.error} />
          <Button type="submit" variant="primary" className="justify-self-end" disabled={create.isPending}>
            Create project
          </Button>
        </form>
      </Dialog>
    </Panel>
  );
}

function Members() {
  const members = useQuery({ queryKey: ["members"], queryFn: () => unwrap(api.GET("/api/v1/members")) });
  return (
    <Panel title="Members" aside="Invitations are not available yet" flush>
      <Loaded query={members} rows={2}>
        {(list) => (
          <Table>
            <thead>
              <tr>
                <th>Name</th>
                <th>Email</th>
                <th>Role</th>
              </tr>
            </thead>
            <tbody>
              {list.map((m) => (
                <tr key={m.user_id}>
                  <td>{m.display_name}</td>
                  <td>{m.email}</td>
                  <td>{words(m.role)}</td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Loaded>
    </Panel>
  );
}

function ApiKeys() {
  const queryClient = useQueryClient();
  const [creating, setCreating] = useState(false);
  const keys = useQuery({ queryKey: ["api-keys"], queryFn: () => unwrap(api.GET("/api/v1/api-keys")) });
  const refresh = (): Promise<void> => queryClient.invalidateQueries({ queryKey: ["api-keys"] });
  const create = useMutation({
    mutationFn: (body: { name: string; role: "service_account" | "viewer"; expires_in_days: number }) =>
      unwrap(api.POST("/api/v1/api-keys", { body })),
    onSuccess: refresh,
  });
  const revoke = useMutation({
    mutationFn: (id: string) => unwrap(api.DELETE("/api/v1/api-keys/{id}", { params: { path: { id } } })),
    onSuccess: refresh,
  });
  const submit = (event: SubmitEvent<HTMLFormElement>): void => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    create.mutate({
      name: text(form, "name"),
      role: form.get("role") as "service_account" | "viewer",
      expires_in_days: Number(text(form, "days")),
    });
  };
  const open = (next: boolean): void => {
    setCreating(next);
    create.reset(); // The key is shown once and must not come back.
  };
  return (
    <Panel
      title="API keys"
      aside={
        <Button className="h-7" onClick={() => open(true)}>
          New key
        </Button>
      }
      flush
    >
      <Loaded query={keys} rows={2}>
        {(list) =>
          list.length === 0 ? (
            <Empty title="No API keys">Use a key to launch runs from CI.</Empty>
          ) : (
            <Table>
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Key</th>
                  <th>Role</th>
                  <th>Last used</th>
                  <th>Expires</th>
                  <th>
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {list.map((k) => (
                  <tr key={k.id}>
                    <td className="font-medium">{k.name}</td>
                    <td className="font-mono text-xs">{k.prefix}…</td>
                    <td>{words(k.role)}</td>
                    <td className="text-soft">{k.last_used_at ? dateTime(k.last_used_at) : "Never"}</td>
                    <td className="text-soft">
                      {k.revoked_at ? "Revoked" : k.expires_at ? dateTime(k.expires_at) : "Never"}
                    </td>
                    <td className="text-right">
                      {!k.revoked_at && (
                        <Button
                          variant="danger"
                          className="h-7"
                          disabled={revoke.isPending}
                          onClick={() => revoke.mutate(k.id)}
                          aria-label={`Revoke ${k.name}`}
                        >
                          Revoke
                        </Button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </Table>
          )
        }
      </Loaded>
      <InlineError error={revoke.error} />
      <Dialog
        open={creating}
        onOpenChange={open}
        title={create.data ? "Copy your key now" : "New API key"}
        description={create.data ? "It is shown once. Only a hash is stored." : "A key belongs to this organization."}
      >
        {create.data ? (
          <div className="grid gap-4">
            <code className="rounded-md border bg-bg p-3 font-mono text-xs break-all">{create.data.token}</code>
            <Button variant="primary" className="justify-self-end" onClick={() => open(false)}>
              Done
            </Button>
          </div>
        ) : (
          <form className="grid gap-4" onSubmit={submit}>
            <Field label="Name">
              <input className={INPUT} name="name" maxLength={120} required placeholder="CI" />
            </Field>
            <Field label="Role">
              <select className={INPUT} name="role" defaultValue="service_account">
                <option value="service_account">Service account: read and launch runs</option>
                <option value="viewer">Viewer: read only</option>
              </select>
            </Field>
            <Field label="Expires after days">
              <input className={INPUT} name="days" type="number" min={1} max={365} defaultValue={90} required />
            </Field>
            <InlineError error={create.error} />
            <Button type="submit" variant="primary" className="justify-self-end" disabled={create.isPending}>
              Create key
            </Button>
          </form>
        )}
      </Dialog>
    </Panel>
  );
}

function AuditLog() {
  const query = useInfiniteQuery({
    queryKey: ["live", "audit"],
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) =>
      unwrap(api.GET("/api/v1/audit-logs", { params: { query: { cursor: pageParam ?? undefined, limit: 20 } } })),
    getNextPageParam: (last) => last.next_cursor ?? undefined,
  });
  const entries = query.data?.pages.flatMap((p) => p.items);
  return (
    <Panel title="Audit log" aside="Entries cannot be changed or deleted" flush>
      {!entries ? (
        <LoadingRows rows={3} />
      ) : entries.length === 0 ? (
        <Empty title="Nothing recorded yet" />
      ) : (
        <Table>
          <thead>
            <tr>
              <th>When</th>
              <th>Who</th>
              <th>Action</th>
              <th>Details</th>
            </tr>
          </thead>
          <tbody>
            {entries.map((e) => (
              <tr key={e.id}>
                <td className="whitespace-nowrap text-soft">{dateTime(e.created_at)}</td>
                <td>{e.actor_label}</td>
                <td className="whitespace-nowrap">{words(e.action.replace(".", " "))}</td>
                <td className="max-w-md truncate font-mono text-xs text-soft">{JSON.stringify(e.metadata)}</td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
      {query.hasNextPage && (
        <div className="border-t p-3">
          <Button onClick={() => void query.fetchNextPage()} disabled={query.isFetchingNextPage}>
            Load more
          </Button>
        </div>
      )}
    </Panel>
  );
}
