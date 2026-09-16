import type { AccountUsageSummary, SessionSummary, SessionUsageSummary, UsageMetricsConfiguration, UsageMetricsSnapshot } from "@promptopus/shared/protocol";
import type { StructuredProcessEvent } from "../sessions/TerminalProcess.js";

export interface AccountUsageProvider {
  readAccountUsage(): Promise<unknown>;
}

export interface CodexUsageTelemetryOptions {
  enabled: boolean;
  accountUsageRefreshMinutes: number;
  accountUsageProvider?: AccountUsageProvider;
}

const UNAVAILABLE_ACCOUNT_USAGE: AccountUsageSummary = {
  state: "unavailable",
  label: "Unavailable",
  message: "Structured Codex account usage telemetry is unavailable.",
  source: "codex-app-server"
};

export class CodexUsageTelemetry {
  private readonly sessionThreads = new Map<string, { threadId: string; context?: { usedTokens: number; modelContextWindow: number; usedPercent: number; updatedAt: string }; turns: Set<string> }>();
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

  mapSessionToThread(sessionId: string, threadId: string): void {
    this.sessionThreads.set(sessionId, { threadId, turns: new Set<string>() });
  }

  handleStructuredEvent(sessionId: string, event: StructuredProcessEvent): boolean {
    const state = this.sessionThreads.get(sessionId);
    const params = eventParams(event.details);
    if (!state || stringValue(params.threadId) !== state.threadId) return false;
    if (event.method === "thread/tokenUsage/updated") {
      const usage = objectValue(params.tokenUsage);
      const last = objectValue(usage?.last);
      const usedTokens = numberValue(last?.totalTokens);
      // App Server sends both `last` and `modelContextWindow` in the
      // `tokenUsage` object. Keep this boundary aligned with the generated
      // App Server schema rather than a flattened terminal-event shape.
      const modelContextWindow = numberValue(usage?.modelContextWindow);
      if (usedTokens === undefined || modelContextWindow === undefined || modelContextWindow <= 0) return false;
      state.context = { usedTokens, modelContextWindow, usedPercent: Math.max(0, Math.min(100, Math.round((usedTokens / modelContextWindow) * 100))), updatedAt: new Date().toISOString() };
      return true;
    }
    if (event.method === "turn/completed") {
      const turn = objectValue(params.turn);
      const id = stringValue(turn?.id);
      if (!id || stringValue(turn?.status) !== "completed") return false;
      const before = state.turns.size;
      state.turns.add(id);
      return state.turns.size !== before;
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
      sessions: Object.fromEntries(sessions.map((session) => [session.id, this.sessionUsage(session.id)])),
      account: this.accountUsage,
      configuration: this.configuration
    };
  }

  private sessionUsage(sessionId: string): SessionUsageSummary {
    const state = this.sessionThreads.get(sessionId);
    if (state) {
      return {
        sessionId,
        threadId: state.threadId,
        context: state.context ? { state: "available", threadId: state.threadId, ...state.context, source: "thread/tokenUsage/updated" } : { state: "unavailable", threadId: state.threadId, message: "Waiting for Codex token usage.", source: "thread/tokenUsage/updated" },
        turns: { state: "available", threadId: state.threadId, completedTurns: state.turns.size, source: "turn/completed" }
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
