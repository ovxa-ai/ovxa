"use client";

import Link from "next/link";
import { Dialog as RadixDialog, Tooltip as RadixTooltip } from "radix-ui";
import { X } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";
import { twMerge } from "tailwind-merge";
import { errorMessage } from "@/lib/api";

/** Joins class names. A later utility replaces an earlier one it conflicts with. */
export const cx = (...classes: (string | false | null | undefined)[]): string => twMerge(classes);

const BUTTON =
  "inline-flex h-8 items-center justify-center gap-1.5 rounded-md border px-3 text-sm font-medium whitespace-nowrap transition-colors disabled:cursor-not-allowed disabled:opacity-50";
const VARIANTS = {
  primary: "border-transparent bg-accent text-accent-ink hover:brightness-110",
  secondary: "bg-surface text-ink hover:bg-raised",
  ghost: "border-transparent text-soft hover:bg-raised hover:text-ink",
  danger: "bg-surface text-critical hover:bg-raised",
};
type Variant = keyof typeof VARIANTS;

export function Button({
  variant = "secondary",
  className,
  ...props
}: ComponentProps<"button"> & { variant?: Variant }) {
  return <button type="button" className={cx(BUTTON, VARIANTS[variant], className)} {...props} />;
}

export function ButtonLink({
  variant = "secondary",
  className,
  ...props
}: ComponentProps<typeof Link> & { variant?: Variant }) {
  return <Link className={cx(BUTTON, VARIANTS[variant], className)} {...props} />;
}

export function PageHeader({
  title,
  description,
  actions,
}: {
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <div className="mb-6 flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
      <div className="min-w-0">
        <h1 className="text-xl font-semibold tracking-tight">{title}</h1>
        {description && <div className="mt-1 max-w-2xl text-soft">{description}</div>}
      </div>
      {actions && <div className="flex flex-wrap gap-2">{actions}</div>}
    </div>
  );
}

export function Panel({
  title,
  aside,
  children,
  className,
  flush,
}: {
  title?: ReactNode;
  aside?: ReactNode;
  children: ReactNode;
  className?: string;
  /** Lets a table reach the edges. */
  flush?: boolean;
}) {
  return (
    <section className={cx("min-w-0 rounded-lg border bg-surface", className)}>
      {title && (
        <header className="flex min-h-11 flex-wrap items-center justify-between gap-2 border-b px-4 py-2">
          <h2 className="font-medium">{title}</h2>
          {aside && <div className="text-xs text-soft">{aside}</div>}
        </header>
      )}
      {/* A wide table scrolls sideways, so the keyboard has to reach it. */}
      <div {...(flush && { tabIndex: 0 })} className={flush ? "overflow-x-auto rounded-b-lg" : "p-4"}>
        {children}
      </div>
    </section>
  );
}

export const Table = ({ className, ...props }: ComponentProps<"table">) => (
  <table
    className={cx(
      "w-full text-left [&_td]:px-4 [&_td]:py-2.5 max-md:[&_td:first-child]:min-w-40 [&_th]:px-4 [&_th]:py-2 [&_th]:text-xs [&_th]:whitespace-nowrap [&_th]:text-soft [&_thead]:border-b [&_tbody_tr]:border-b [&_tbody_tr:last-child]:border-0",
      className,
    )}
    {...props}
  />
);

export const INPUT =
  "h-8 w-full rounded-md border bg-bg px-2.5 text-sm text-ink placeholder:text-soft disabled:opacity-60";

export function Field({
  label,
  hint,
  error,
  children,
}: {
  label: string;
  hint?: ReactNode;
  error?: string | undefined;
  children: ReactNode;
}) {
  return (
    <label className="grid content-start gap-1.5">
      <span className="font-medium">{label}</span>
      {children}
      {hint && !error && <span className="text-xs text-soft">{hint}</span>}
      {error && (
        <span role="alert" className="text-xs text-critical">
          {error}
        </span>
      )}
    </label>
  );
}

export const Skeleton = ({ className }: { className?: string }) => (
  <div className={cx("animate-pulse rounded-md bg-raised", className)} aria-hidden />
);

export const LoadingRows = ({ rows = 5 }: { rows?: number }) => (
  <div className="grid gap-3 p-4" role="status" aria-label="Loading">
    {Array.from({ length: rows }, (_, i) => (
      <Skeleton key={i} className="h-5" />
    ))}
  </div>
);

export function Empty({ title, children, action }: { title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="grid justify-items-start gap-3 px-6 py-10">
      <div>
        <p className="font-medium">{title}</p>
        {children && <div className="mt-1 max-w-md text-soft">{children}</div>}
      </div>
      {action}
    </div>
  );
}

export function ErrorState({ error, retry }: { error: unknown; retry?: () => void }) {
  return (
    <div role="alert" className="grid justify-items-start gap-3 px-6 py-10">
      <div>
        <p className="font-medium">This could not be loaded</p>
        <p className="mt-1 max-w-md text-soft">{errorMessage(error)}</p>
      </div>
      {retry && <Button onClick={retry}>Try again</Button>}
    </div>
  );
}

/** Renders a query's loading and error states, then its data. */
export function Loaded<T>({
  query,
  children,
  rows,
}: {
  query: { data: T | undefined; error: unknown; refetch: () => unknown };
  children: (data: T) => ReactNode;
  rows?: number;
}) {
  // Data that is already there stays visible if a background refresh fails.
  if (query.data !== undefined) return <>{children(query.data)}</>;
  if (query.error) return <ErrorState error={query.error} retry={() => void query.refetch()} />;
  return <LoadingRows rows={rows ?? 5} />;
}

export function InlineError({ error }: { error: unknown }) {
  if (!error) return null;
  return (
    <p role="alert" className="text-critical">
      {errorMessage(error)}
    </p>
  );
}

export function Dialog({
  open,
  onOpenChange,
  title,
  description,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: string;
  children: ReactNode;
}) {
  return (
    <RadixDialog.Root open={open} onOpenChange={onOpenChange}>
      <RadixDialog.Portal>
        <RadixDialog.Overlay className="fixed inset-0 z-40 bg-black/60" />
        <RadixDialog.Content
          {...(!description && { "aria-describedby": undefined })}
          className="fixed top-[12vh] left-1/2 z-50 max-h-[76vh] w-[min(560px,calc(100vw-32px))] -translate-x-1/2 overflow-y-auto rounded-lg border bg-surface p-5 shadow-xl"
        >
          <div className="mb-4 flex items-start justify-between gap-4">
            <div>
              <RadixDialog.Title className="text-base font-semibold">{title}</RadixDialog.Title>
              {description && (
                <RadixDialog.Description className="mt-1 text-soft">{description}</RadixDialog.Description>
              )}
            </div>
            <RadixDialog.Close asChild>
              <Button variant="ghost" className="w-8 shrink-0 px-0" aria-label="Close">
                <X size={16} />
              </Button>
            </RadixDialog.Close>
          </div>
          {children}
        </RadixDialog.Content>
      </RadixDialog.Portal>
    </RadixDialog.Root>
  );
}

export function Tooltip({ content, children }: { content: ReactNode; children: ReactNode }) {
  return (
    <RadixTooltip.Root>
      <RadixTooltip.Trigger asChild>{children}</RadixTooltip.Trigger>
      <RadixTooltip.Portal>
        <RadixTooltip.Content
          sideOffset={6}
          className="z-50 max-w-xs rounded-md border bg-raised px-2.5 py-1.5 text-xs text-ink shadow-lg"
        >
          {content}
        </RadixTooltip.Content>
      </RadixTooltip.Portal>
    </RadixTooltip.Root>
  );
}
export const TooltipProvider = RadixTooltip.Provider;

/** Marks an amount that nobody was billed for. */
export const Estimated = () => (
  <Tooltip content="Estimated from AWS Fargate list prices and measured time. Local sessions are not billed.">
    <button type="button" className="ml-1 rounded-sm border px-1 text-[11px] leading-4 text-soft">
      est.
    </button>
  </Tooltip>
);

export function Stat({ label, value, note }: { label: string; value: ReactNode; note?: ReactNode }) {
  return (
    <div className="min-w-0 px-4 py-3.5">
      <div className="text-xs text-soft">{label}</div>
      <div className="mt-1 text-xl font-semibold tracking-tight">{value}</div>
      {note && <div className="mt-0.5 text-xs text-soft">{note}</div>}
    </div>
  );
}

/** One row of figures separated by hairlines. */
export const StatRow = ({ children, className }: { children: ReactNode; className?: string }) => (
  <div
    className={cx(
      "grid gap-px overflow-hidden rounded-lg border bg-line *:bg-surface max-lg:*:last:odd:col-span-2",
      className,
    )}
  >
    {children}
  </div>
);
