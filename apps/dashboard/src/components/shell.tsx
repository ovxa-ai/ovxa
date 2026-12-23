"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Command } from "cmdk";
import {
  Bot,
  ChevronsUpDown,
  FlaskConical,
  Gauge,
  ListVideo,
  LogOut,
  Menu,
  Moon,
  PanelLeft,
  Radio,
  Receipt,
  Route,
  Scale,
  Search,
  Settings,
  Sun,
  type LucideIcon,
} from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { Dialog as RadixDialog, DropdownMenu } from "radix-ui";
import { useEffect, useState, type ReactNode } from "react";
import { api, forgetOrganization, unwrap } from "@/lib/api";
import { useLiveUpdates } from "@/lib/live";
import { SessionProvider, useSession } from "@/lib/session";
import { Logo } from "./logo";
import { Button, cx, ErrorState, Tooltip } from "./ui";

const NAVIGATION: { href: string; label: string; icon: LucideIcon }[] = [
  { href: "/", label: "Overview", icon: Gauge },
  { href: "/experiments", label: "Experiments", icon: FlaskConical },
  { href: "/live", label: "Live", icon: Radio },
  { href: "/sessions", label: "Sessions", icon: ListVideo },
  { href: "/compare", label: "Compare", icon: Scale },
  { href: "/agents", label: "Agents", icon: Bot },
  { href: "/scenarios", label: "Scenarios", icon: Route },
  { href: "/costs", label: "Costs", icon: Receipt },
  { href: "/settings", label: "Settings", icon: Settings },
];

const isCurrent = (pathname: string, href: string): boolean =>
  href === "/"
    ? pathname === "/"
    : pathname.startsWith(href) || (href === "/experiments" && pathname.startsWith("/runs"));

export function Shell({ children }: { children: ReactNode }) {
  return (
    <SessionProvider
      fallback={(error, retry) =>
        error ? (
          <main className="mx-auto max-w-xl pt-24">
            <ErrorState error={error} retry={retry} />
          </main>
        ) : (
          <main className="grid min-h-screen place-items-center" aria-busy="true" aria-label="Loading">
            <Logo />
          </main>
        )
      }
    >
      <Frame>{children}</Frame>
    </SessionProvider>
  );
}

function Frame({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const { organization } = useSession();
  const connected = useLiveUpdates(organization.id);
  const [collapsed, setCollapsed] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [searching, setSearching] = useState(false);

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setSearching((open) => !open);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const section = NAVIGATION.find((n) => isCurrent(pathname, n.href));
  return (
    <div className="flex min-h-screen">
      <a
        href="#content"
        className="sr-only z-50 rounded-md bg-accent px-3 py-2 text-accent-ink focus:not-sr-only focus:fixed focus:top-2 focus:left-2"
      >
        Skip to content
      </a>
      <aside
        aria-label="Sidebar"
        className={cx(
          "sticky top-0 hidden h-screen shrink-0 border-r bg-sidebar md:block",
          collapsed ? "w-14" : "w-56",
        )}
      >
        <Sidebar collapsed={collapsed} onNavigate={() => undefined} />
      </aside>
      <RadixDialog.Root open={mobileOpen} onOpenChange={setMobileOpen}>
        <RadixDialog.Portal>
          <RadixDialog.Overlay className="fixed inset-0 z-40 bg-black/60 md:hidden" />
          <RadixDialog.Content
            aria-describedby={undefined}
            className="fixed inset-y-0 left-0 z-50 w-64 border-r bg-sidebar md:hidden"
          >
            <RadixDialog.Title className="sr-only">Navigation</RadixDialog.Title>
            <Sidebar collapsed={false} onNavigate={() => setMobileOpen(false)} />
          </RadixDialog.Content>
        </RadixDialog.Portal>
      </RadixDialog.Root>

      <div className="min-w-0 flex-1">
        <header className="sticky top-0 z-30 flex h-12 items-center gap-2 border-b bg-bg px-3 md:px-5">
          <Button
            variant="ghost"
            className="w-8 px-0 md:hidden"
            onClick={() => setMobileOpen(true)}
            aria-label="Open navigation"
          >
            <Menu size={16} />
          </Button>
          <Button
            variant="ghost"
            className="-ml-2 hidden w-8 px-0 md:inline-flex"
            onClick={() => setCollapsed(!collapsed)}
            aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
          >
            <PanelLeft size={16} />
          </Button>
          <nav aria-label="Breadcrumb" className="flex min-w-0 items-center gap-2 text-soft">
            <ProjectSelector />
            {section && (
              <>
                <span aria-hidden className="hidden sm:inline">
                  /
                </span>
                <Link href={section.href} className="hidden text-ink hover:underline sm:inline">
                  {section.label}
                </Link>
              </>
            )}
          </nav>
          <div className="ml-auto flex items-center gap-2">
            {!connected && (
              <Tooltip content="Live updates are reconnecting. The page still refreshes every few seconds.">
                <button type="button" className="text-xs text-warn">
                  Reconnecting
                </button>
              </Tooltip>
            )}
            <Button onClick={() => setSearching(true)} aria-keyshortcuts="Meta+K Control+K">
              <Search size={14} aria-hidden />
              <span className="text-soft max-lg:sr-only">Search</span>
              <kbd aria-hidden className="hidden font-mono text-[11px] text-soft lg:inline">
                ⌘K
              </kbd>
            </Button>
            <ThemeToggle />
          </div>
        </header>
        <main id="content" className="mx-auto max-w-[1360px] px-4 py-6 md:px-8">
          {children}
        </main>
      </div>
      <Palette open={searching} onOpenChange={setSearching} />
    </div>
  );
}

function Sidebar({ collapsed, onNavigate }: { collapsed: boolean; onNavigate: () => void }) {
  const pathname = usePathname();
  const { user, organization, selectOrganization } = useSession();
  const router = useRouter();
  const queryClient = useQueryClient();
  const signOut = async (): Promise<void> => {
    await unwrap(api.POST("/api/v1/auth/logout"));
    forgetOrganization();
    queryClient.clear();
    router.replace("/login");
  };
  return (
    <div className="flex h-full flex-col">
      <Link href="/" onClick={onNavigate} className="flex h-12 items-center overflow-hidden px-4">
        <Logo />
      </Link>
      <nav aria-label="Main" className="grid gap-0.5 p-2">
        {NAVIGATION.map(({ href, label, icon: Icon }) => {
          const current = isCurrent(pathname, href);
          return (
            <Link
              key={href}
              href={href}
              onClick={onNavigate}
              aria-current={current ? "page" : undefined}
              title={collapsed ? label : undefined}
              className={cx(
                "flex h-8 items-center gap-2.5 rounded-md px-2.5",
                current ? "bg-raised font-medium text-ink" : "text-soft hover:bg-raised/60 hover:text-ink",
              )}
            >
              <Icon size={16} aria-hidden className="shrink-0" />
              <span className={collapsed ? "sr-only" : undefined}>{label}</span>
            </Link>
          );
        })}
      </nav>
      <div className="mt-auto border-t p-2">
        <DropdownMenu.Root>
          <DropdownMenu.Trigger
            className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-raised"
            aria-label={`Account: ${organization.name} ${user.email}`}
          >
            <span className="grid size-6 shrink-0 place-items-center rounded-md bg-raised text-xs font-medium">
              {organization.name.charAt(0)}
            </span>
            {!collapsed && (
              <>
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium">{organization.name}</span>
                  <span className="block truncate text-xs text-soft">{user.email}</span>
                </span>
                <ChevronsUpDown size={14} className="shrink-0 text-soft" aria-hidden />
              </>
            )}
          </DropdownMenu.Trigger>
          <DropdownMenu.Portal>
            <DropdownMenu.Content
              side="top"
              align="start"
              sideOffset={6}
              className="z-50 min-w-56 rounded-md border bg-surface p-1 shadow-xl"
            >
              <DropdownMenu.Label className="px-2 py-1.5 text-xs text-soft">Organizations</DropdownMenu.Label>
              <DropdownMenu.RadioGroup value={organization.id} onValueChange={selectOrganization}>
                {user.organizations.map((o) => (
                  <DropdownMenu.RadioItem key={o.id} value={o.id} className={MENU_ITEM}>
                    {o.name}
                    <DropdownMenu.ItemIndicator className="ml-auto text-accent">Current</DropdownMenu.ItemIndicator>
                  </DropdownMenu.RadioItem>
                ))}
              </DropdownMenu.RadioGroup>
              <DropdownMenu.Separator className="my-1 border-t" />
              <DropdownMenu.Item className={MENU_ITEM} onSelect={() => void signOut()}>
                <LogOut size={14} aria-hidden /> Sign out
              </DropdownMenu.Item>
            </DropdownMenu.Content>
          </DropdownMenu.Portal>
        </DropdownMenu.Root>
      </div>
    </div>
  );
}

const MENU_ITEM =
  "flex h-8 cursor-pointer items-center gap-2 rounded px-2 text-sm outline-none data-[highlighted]:bg-raised";

function ProjectSelector() {
  const { projectId, selectProject } = useSession();
  const projects = useQuery({ queryKey: ["projects"], queryFn: () => unwrap(api.GET("/api/v1/projects")) });
  return (
    <select
      aria-label="Project"
      className="h-8 max-w-44 truncate rounded-md bg-transparent px-1 text-soft hover:text-ink [&>option]:bg-surface"
      value={projectId ?? ""}
      onChange={(e) => selectProject(e.target.value || null)}
    >
      <option value="">All projects</option>
      {projects.data?.map((p) => (
        <option key={p.id} value={p.id}>
          {p.name}
        </option>
      ))}
    </select>
  );
}

function ThemeToggle() {
  const toggle = (): void => {
    const root = document.documentElement;
    const next = root.dataset["theme"] === "dark" ? "light" : "dark";
    root.dataset["theme"] = next;
    localStorage.setItem("ovxa.theme", next);
  };
  return (
    <Button variant="ghost" className="w-8 px-0" onClick={toggle} aria-label="Switch between light and dark">
      <Sun size={16} className="hidden dark:block" />
      <Moon size={16} className="dark:hidden" />
    </Button>
  );
}

function Palette({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const router = useRouter();
  const search = { enabled: open, staleTime: 10_000 };
  const experiments = useQuery({
    queryKey: ["palette", "experiments"],
    queryFn: () => unwrap(api.GET("/api/v1/experiments")),
    ...search,
  });
  const agents = useQuery({
    queryKey: ["palette", "agents"],
    queryFn: () => unwrap(api.GET("/api/v1/agents")),
    ...search,
  });
  const scenarios = useQuery({
    queryKey: ["palette", "scenarios"],
    queryFn: () => unwrap(api.GET("/api/v1/scenarios")),
    ...search,
  });
  const go = (href: string) => (): void => {
    onOpenChange(false);
    router.push(href);
  };
  const group =
    "[&_[cmdk-group-heading]]:px-3 [&_[cmdk-group-heading]]:py-1.5 [&_[cmdk-group-heading]]:text-xs [&_[cmdk-group-heading]]:text-soft";
  const item = "flex h-9 cursor-pointer items-center gap-2 rounded-md px-3 data-[selected=true]:bg-raised";
  return (
    <Command.Dialog
      open={open}
      onOpenChange={onOpenChange}
      label="Search"
      overlayClassName="fixed inset-0 z-40 bg-black/60"
      contentClassName="fixed top-[14vh] left-1/2 z-50 w-[min(560px,calc(100vw-32px))] -translate-x-1/2 overflow-hidden rounded-lg border bg-surface shadow-xl"
    >
      <Command.Input
        autoFocus
        placeholder="Go to a page, experiment, agent or scenario"
        className="h-12 w-full border-b bg-transparent px-4 outline-none placeholder:text-soft"
      />
      <Command.List className="max-h-80 overflow-y-auto p-1.5">
        <Command.Empty className="px-3 py-6 text-soft">Nothing matches.</Command.Empty>
        <Command.Group heading="Pages" className={group}>
          <Command.Item className={item} onSelect={go("/experiments/new")}>
            New experiment
          </Command.Item>
          {NAVIGATION.map((n) => (
            <Command.Item key={n.href} className={item} onSelect={go(n.href)}>
              {n.label}
            </Command.Item>
          ))}
        </Command.Group>
        <Command.Group heading="Experiments" className={group}>
          {experiments.data?.items.map((e) => (
            <Command.Item
              key={e.id}
              value={`experiment ${e.name} ${e.id}`}
              className={item}
              onSelect={go(`/experiments/${e.id}`)}
            >
              {e.name}
            </Command.Item>
          ))}
        </Command.Group>
        <Command.Group heading="Agents" className={group}>
          {agents.data?.map((a) => (
            <Command.Item key={a.id} value={`agent ${a.name}`} className={item} onSelect={go(`/agents/${a.id}`)}>
              {a.name}
            </Command.Item>
          ))}
        </Command.Group>
        <Command.Group heading="Scenarios" className={group}>
          {scenarios.data?.map((s) => (
            <Command.Item key={s.id} value={`scenario ${s.name}`} className={item} onSelect={go(`/scenarios/${s.id}`)}>
              {s.name}
            </Command.Item>
          ))}
        </Command.Group>
      </Command.List>
    </Command.Dialog>
  );
}
