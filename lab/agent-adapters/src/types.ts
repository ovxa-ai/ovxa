import type { Schemas } from "@ovxa/api-client";
import type { Locator, Page, Response } from "playwright-core";

export type AgentConfig = Schemas["AgentConfig"];
export type AgentReport = Schemas["AgentReport"];
export type AdapterKind = Schemas["AdapterKind"];

/** The part of a session that an agent may know about. */
export type AgentTask = Pick<Schemas["Assignment"], "objective" | "task" | "constraints" | "site_url"> & {
  credentials: { email: string; password: string };
};

/**
 * The agent's only way to act. Every call is counted against the step limit
 * and recorded with a screenshot, so an agent cannot act unobserved.
 */
export interface BrowserTools {
  /** For reading. Agents must act through the methods below. */
  readonly page: Page;
  readonly signal: AbortSignal;
  goto(name: string, path: string): Promise<Response | null>;
  click(name: string, target: Locator, options?: { timeoutMs?: number | null }): Promise<ClickResult>;
  fill(name: string, target: Locator, value: string, options?: { sensitive?: boolean }): Promise<void>;
  select(name: string, target: Locator, value: string): Promise<void>;
  check(name: string, target: Locator): Promise<void>;
  /** Records why the agent does what it does next. */
  decide(name: string, reason: string, detail?: Record<string, unknown>): void;
}

/** What a click led to. `no_answer` means the time limit passed first. */
export type ClickResult = { kind: "loaded"; status: number } | { kind: "no_answer" };

export interface AdapterDescriptor {
  kind: AdapterKind;
  displayName: string;
  provider: string;
  /** Nothing here is a commercial agent, and nothing may claim to be one. */
  integration: "custom_implementation";
  supportedBrowsers: readonly ("chromium" | "firefox" | "webkit")[];
  capabilities: readonly string[];
  authentication: "none";
  costModel: "compute_only";
}

export interface AgentUsage {
  inputTokens: number;
  outputTokens: number;
}

/** One agent working on one session. */
export interface AgentSession {
  /** Brings the agent to its starting point, for example by signing in. */
  prepareEnvironment(): Promise<void>;
  executeTask(): Promise<void>;
  collectResults(): AgentReport;
  collectUsage(): AgentUsage;
  /** Must be safe to call at any time, also after a failure. */
  cleanup(): Promise<void>;
}

export interface AgentAdapter {
  readonly descriptor: AdapterDescriptor;
  /** Returns problems; an empty list means the configuration is usable. */
  validateConfiguration(config: AgentConfig): string[];
  /** Cancellation goes through `tools.signal`. */
  initialize(task: AgentTask, config: AgentConfig, tools: BrowserTools): AgentSession;
}
