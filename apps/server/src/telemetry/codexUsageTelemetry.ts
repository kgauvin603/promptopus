import type { AccountUsageSummary, SessionSummary, SessionUsageSummary, UsageMetricsConfiguration, UsageMetricsSnapshot } from "@promptopus/shared/protocol";
import type { StructuredProcessEvent } from "../sessions/TerminalProcess.js";

export interface AccountUsageProvider {
  readAccountUsage(): Promise<unknown>;
}

export interface CodexUsageTelemetryOptions {
  enabled: boolean;
  accountUsageRefreshMinutes: number;
  accountUsageProvider?: AccountUsageProvider;
  turnCountEnabled?: boolean;
  tokenCountEnabled?: boolean;
}

const UNAVAILABLE_ACCOUNT_USAGE: AccountUsageSummary = {
  state: "unavailable",
  label: "Unavailable",
  message: "Structured Codex account usage telemetry is unavailable.",
  source: "codex-app-server"
};

export class CodexUsageTelemetry {
  private readonly sessionThreads = new Map<string, { threadId: string; context?: { usedTokens: number; modelContextWindow: number; usedPercent: number; updatedAt: string; cumulativeTokens?: number; inputTokens?: number; cachedInputTokens?: number; outputTokens?: number; reasoningOutputTokens?: number }; turns: Set<string>; completedTurns: number; submitted: Set<string>; errors: Set<string> }>();
  private readonly externalSessions = new Map<string, { threadId: string; completedTurns: number; completedTurnKeys: string[]; activeContextTokens?: number; cumulativeTokens?: number; inputTokens?: number; cachedInputTokens?: number; outputTokens?: number; updatedAt?: string }>();
  private accountUsage: AccountUsageSummary = UNAVAILABLE_ACCOUNT_USAGE;
  private inFlightAccountUsage: Promise<AccountUsageSummary> | undefined;
  private accountUsageRequestCount = 0;

  constructor(private readonly options: CodexUsageTelemetryOptions) {}

  get configuration(): UsageMetricsConfiguration {
    return {
      enabled: this.options.enabled,
      accountUsageRefreshMinutes: this.options.accountUsageRefreshMinutes,
      telemetryMethods: {
        threadTokenUsageUpdated: true,
        turnCompleted: true,
        accountUsageRead: true
      }
    };
  }

  get accountRequestsForTests(): number {
    return this.accountUsageRequestCount;
  }

  mapSessionToThread(sessionId: string, threadId: string, restored?: { completedTurns?: number; completedTurnKeys?: string[]; activeContextTokens?: number; modelContextWindow?: number; cumulativeTokens?: number; inputTokens?: number; cachedInputTokens?: number; outputTokens?: number; reasoningOutputTokens?: number; lastTokenEventAt?: string }): void {
    const current = this.sessionThreads.get(sessionId);
    if (current?.threadId === threadId) return;
    const turns = new Set((restored?.completedTurnKeys ?? []).slice(-256));
    const usedTokens = restored?.activeContextTokens;
    const modelContextWindow = restored?.modelContextWindow;
    const context = validToken(usedTokens) && validToken(modelContextWindow) && modelContextWindow > 12_000 && restored?.lastTokenEventAt
      ? { usedTokens, modelContextWindow, usedPercent: contextUsedPercent(usedTokens, modelContextWindow), updatedAt: restored.lastTokenEventAt, ...(restored.cumulativeTokens === undefined ? {} : { cumulativeTokens: restored.cumulativeTokens }), ...(restored.inputTokens === undefined ? {} : { inputTokens: restored.inputTokens }), ...(restored.cachedInputTokens === undefined ? {} : { cachedInputTokens: restored.cachedInputTokens }), ...(restored.outputTokens === undefined ? {} : { outputTokens: restored.outputTokens }), ...(restored.reasoningOutputTokens === undefined ? {} : { reasoningOutputTokens: restored.reasoningOutputTokens }) }
      : undefined;
    this.sessionThreads.set(sessionId, { threadId, turns, completedTurns: restored?.completedTurns ?? 0, submitted: new Set(), errors: new Set(), ...(context ? { context } : {}) });
  }

  recordExternalUsage(sessionId: string, usage: { threadId: string; completedTurns: number; completedTurnKeys: string[]; activeContextTokens?: number; cumulativeTokens?: number; inputTokens?: number; cachedInputTokens?: number; outputTokens?: number; updatedAt?: string }): void {
    this.externalSessions.set(sessionId, { ...usage, completedTurnKeys: usage.completedTurnKeys.slice(-256) });
  }

  forgetExternalUsage(sessionId: string): void {
    this.externalSessions.delete(sessionId);
  }

  sessionState(sessionId: string): { completedTurns: number; completedTurnKeys: string[]; activeContextTokens?: number; modelContextWindow?: number; cumulativeTokens?: number; inputTokens?: number; cachedInputTokens?: number; outputTokens?: number; reasoningOutputTokens?: number; lastTokenEventAt?: string } | undefined {
    const state = this.sessionThreads.get(sessionId);
    if (!state) return undefined;
    return { completedTurns: state.completedTurns, completedTurnKeys: [...state.turns], ...(state.context ? { activeContextTokens: state.context.usedTokens, modelContextWindow: state.context.modelContextWindow, lastTokenEventAt: state.context.updatedAt, ...(state.context.cumulativeTokens === undefined ? {} : { cumulativeTokens: state.context.cumulativeTokens }), ...(state.context.inputTokens === undefined ? {} : { inputTokens: state.context.inputTokens }), ...(state.context.cachedInputTokens === undefined ? {} : { cachedInputTokens: state.context.cachedInputTokens }), ...(state.context.outputTokens === undefined ? {} : { outputTokens: state.context.outputTokens }), ...(state.context.reasoningOutputTokens === undefined ? {} : { reasoningOutputTokens: state.context.reasoningOutputTokens }) } : {}) };
  }

  handleStructuredEvent(sessionId: string, event: StructuredProcessEvent): boolean {
    const state = this.sessionThreads.get(sessionId);
    const params = eventParams(event.details);
    if (!state || stringValue(params.threadId) !== state.threadId) return false;
    if (event.method === "promptopus/turn/submitted") {
      const id = stringValue(params.turnId);
      if (id) state.submitted.add(id);
      return false;
    }
    if (event.method === "item/started" || event.method === "item/completed") {
      const id = stringValue(params.turnId);
      if (id && (objectValue(params.item)?.type === "userMessage" || objectValue(params.item)?.type === "agentMessage")) state.submitted.add(id);
      return false;
    }
    if (event.method === "turn/failed" || event.method === "turn/interrupted") {
      const id = stringValue(objectValue(params.turn)?.id);
      if (id) state.errors.add(id);
      return false;
    }
    if (event.method === "thread/tokenUsage/updated") {
      if (this.options.tokenCountEnabled === false) return false;
      const usage = objectValue(params.tokenUsage);
      const last = objectValue(usage?.last);
      const usedTokens = numberValue(last?.totalTokens);
      // App Server sends both `last` and `modelContextWindow` in the
      // `tokenUsage` object. Keep this boundary aligned with the generated
      // App Server schema rather than a flattened terminal-event shape.
      const modelContextWindow = numberValue(usage?.modelContextWindow);
      if (!validToken(usedTokens) || !validToken(modelContextWindow) || modelContextWindow <= 12_000) { delete state.context; return true; }
      const cumulativeTokens = numberValue(objectValue(usage?.total)?.totalTokens);
      state.context = { usedTokens, modelContextWindow, usedPercent: contextUsedPercent(usedTokens, modelContextWindow), updatedAt: new Date().toISOString(), ...(validToken(cumulativeTokens) ? { cumulativeTokens } : {}), ...(validToken(last?.inputTokens) ? { inputTokens: last.inputTokens } : {}), ...(validToken(last?.cachedInputTokens) ? { cachedInputTokens: last.cachedInputTokens } : {}), ...(validToken(last?.outputTokens) ? { outputTokens: last.outputTokens } : {}), ...(validToken(last?.reasoningOutputTokens) ? { reasoningOutputTokens: last.reasoningOutputTokens } : {}) };
      return true;
    }
    if (event.method === "turn/completed") {
      if (this.options.turnCountEnabled === false) return false;
      const turn = objectValue(params.turn);
      const id = stringValue(turn?.id);
      const itemTypes = Array.isArray(turn?.items) ? turn.items.map((item) => objectValue(item)?.type) : [];
      // Observer subscriptions do not consistently replay the TUI's private
      // userMessage item. A completed agent reply is the structured evidence
      // of an interactive response; compaction-only turns have no agent reply.
      const interactiveReply = itemTypes.includes("userMessage") || itemTypes.includes("agentMessage");
      if (!id || stringValue(turn?.status) !== "completed" || turn?.error != null || (!state.submitted.has(id) && !interactiveReply) || state.errors.has(id)) return false;
      const key = `${state.threadId}:${id}`;
      if (state.turns.has(key)) return false;
      state.turns.add(key);
      state.completedTurns += 1;
      state.submitted.delete(id);
      if (state.turns.size > 256) state.turns.delete(state.turns.values().next().value as string);
      return true;
    }
    return false;
  }

  async refreshAccountUsage(): Promise<AccountUsageSummary> {
    if (!this.options.enabled) {
      this.accountUsage = UNAVAILABLE_ACCOUNT_USAGE;
      return this.accountUsage;
    }
    if (this.inFlightAccountUsage) return this.inFlightAccountUsage;
    if (!this.options.accountUsageProvider) {
      this.accountUsage = UNAVAILABLE_ACCOUNT_USAGE;
      return this.accountUsage;
    }

    this.accountUsage = {
      state: "loading",
      label: "Loading",
      source: "codex-app-server"
    };
    this.accountUsageRequestCount += 1;
    this.inFlightAccountUsage = this.options.accountUsageProvider.readAccountUsage()
      .then((payload) => {
        this.accountUsage = normalizeAccountUsage(payload);
        return this.accountUsage;
      })
      .catch((error) => {
        this.accountUsage = {
          state: "unavailable",
          label: "Unavailable",
          message: error instanceof Error ? error.message : "Structured Codex account usage telemetry is unavailable.",
          source: "codex-app-server"
        };
        return this.accountUsage;
      })
      .finally(() => {
        this.inFlightAccountUsage = undefined;
      });
    return this.inFlightAccountUsage;
  }

  snapshot(sessions: SessionSummary[]): UsageMetricsSnapshot {
    return {
      sessions: Object.fromEntries(sessions.map((session) => [session.id, this.sessionUsage(session)])),
      account: this.accountUsage,
      configuration: this.configuration
    };
  }

  private sessionUsage(session: SessionSummary): SessionUsageSummary {
    const sessionId = session.id;
    const external = this.externalSessions.get(sessionId);
    if (external) {
      return {
        sessionId,
        threadId: external.threadId,
        context: {
          state: "unavailable",
          threadId: external.threadId,
          ...(external.activeContextTokens === undefined ? {} : { usedTokens: external.activeContextTokens }),
          ...(external.cumulativeTokens === undefined ? {} : { cumulativeTokens: external.cumulativeTokens }),
          ...(external.inputTokens === undefined ? {} : { inputTokens: external.inputTokens }),
          ...(external.cachedInputTokens === undefined ? {} : { cachedInputTokens: external.cachedInputTokens }),
          ...(external.outputTokens === undefined ? {} : { outputTokens: external.outputTokens }),
          ...(external.updatedAt === undefined ? {} : { updatedAt: external.updatedAt }),
          message: "Claude Code records token usage but does not expose its context-window limit to the interactive CLI.",
          source: "claude-history"
        },
        turns: { state: "available", threadId: external.threadId, completedTurns: external.completedTurns, ...(external.updatedAt === undefined ? {} : { updatedAt: external.updatedAt }), source: "claude-history" }
      };
    }
    const state = this.sessionThreads.get(sessionId);
    if (state) {
      return {
        sessionId,
        threadId: state.threadId,
        context: this.options.tokenCountEnabled !== false && (!session.telemetry || session.telemetry.state === "connected") && state.context && Date.now() - Date.parse(state.context.updatedAt) < 10 * 60 * 1000 ? { state: "available", threadId: state.threadId, ...state.context, source: "thread/tokenUsage/updated" } : { state: "unavailable", threadId: state.threadId, message: this.options.tokenCountEnabled === false ? "Token counting disabled." : "Waiting for fresh Codex token usage.", source: "thread/tokenUsage/updated" },
        turns: this.options.turnCountEnabled === false ? { state: "unavailable", completedTurns: 0, message: "Turn counting disabled." } : { state: "available", threadId: state.threadId, completedTurns: state.completedTurns, source: "turn/completed" }
      };
    }
    return {
      sessionId,
      context: {
        state: "unavailable",
        message: "Unavailable for interactive tmux sessions: Codex App Server cannot observe the TUI thread without --remote.",
        source: "interactive-tui"
      },
      turns: {
        state: "unavailable",
        completedTurns: 0,
        message: "Unavailable for interactive tmux sessions: Codex App Server cannot observe the TUI thread without --remote.",
        source: "interactive-tui"
      }
    };
  }
}

function validToken(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Codex CLI 0.162.1's TUI reserves 12K baseline tokens in its context gauge. */
function contextUsedPercent(usedTokens: number, window: number): number {
  return Math.max(0, Math.min(100, ((usedTokens - 12_000) / (window - 12_000)) * 100));
}

export function normalizeAccountUsage(payload: unknown): AccountUsageSummary {
  const params = eventParams(payload);
  const dailyBuckets = Array.isArray(params.dailyUsageBuckets) ? params.dailyUsageBuckets : [];
  if (dailyBuckets.length > 0) {
    const usableBuckets = dailyBuckets
      .map((bucket) => ({
        startDate: stringValue(objectValue(bucket)?.startDate),
        tokens: numberValue(objectValue(bucket)?.tokens)
      }))
      .filter((bucket): bucket is { startDate: string; tokens: number } => Boolean(bucket.startDate) && bucket.tokens !== undefined)
      .slice(-7);
    if (usableBuckets.length > 0) {
      const totalTokens = usableBuckets.reduce((sum, bucket) => sum + bucket.tokens, 0);
      const periodLabel = formatBucketPeriod(usableBuckets);
      return {
        state: "available",
        label: `${formatCompactTokens(totalTokens)} tokens this week`,
        totalTokens,
        updatedAt: new Date().toISOString(),
        source: "account/usage/read",
        ...(periodLabel === undefined ? {} : { periodLabel })
      };
    }
  }

  const summary = objectValue(params.summary);
  const lifetimeTokens = numberValue(summary?.lifetimeTokens);
  if (lifetimeTokens !== undefined) {
    return {
      state: "available",
      label: `${formatCompactTokens(lifetimeTokens)} tokens lifetime`,
      totalTokens: lifetimeTokens,
      updatedAt: new Date().toISOString(),
      source: "account/usage/read"
    };
  }
  return UNAVAILABLE_ACCOUNT_USAGE;
}

function formatCompactTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${trimTrailingZero((tokens / 1_000_000).toFixed(1))}M`;
  if (tokens >= 1_000) return `${trimTrailingZero((tokens / 1_000).toFixed(1))}K`;
  return String(tokens);
}

function trimTrailingZero(value: string): string {
  return value.endsWith(".0") ? value.slice(0, -2) : value;
}

function formatBucketPeriod(buckets: Array<{ startDate: string }>): string | undefined {
  const first = buckets[0]?.startDate;
  const last = buckets[buckets.length - 1]?.startDate;
  if (!first || !last) return undefined;
  return first === last ? first : `${first} - ${last}`;
}

function eventParams(value: unknown): Record<string, unknown> {
  const object = objectValue(value);
  if (!object) return {};
  return objectValue(object.params) ?? object;
}

function objectValue(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}
