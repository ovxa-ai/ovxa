import { deterministicBrowser } from "./deterministic-browser.ts";
import { deterministicForm } from "./deterministic-form.ts";
import type { AdapterKind, AgentAdapter } from "./types.ts";

export * from "./types.ts";

/** Typed by adapter kind, so a kind the API can assign always has an adapter. */
const ADAPTERS: Record<AdapterKind, AgentAdapter> = {
  deterministic_browser: deterministicBrowser,
  deterministic_form: deterministicForm,
};

export const adapterFor = (kind: AdapterKind): AgentAdapter => ADAPTERS[kind];
