import type { AccountUsageSummary, SessionUsageSummary } from "@promptopus/shared/protocol";

export interface ContextUsageDisplay {
  label: string;
  percent: number | null;
  critical: boolean;
  title: string;
}

export function contextUsageDisplay(usage: SessionUsageSummary | undefined, stale: boolean): ContextUsageDisplay {
  const context = usage?.context;
  if (!context || context.state !== "available" || context.usedPercent === undefined || context.modelContextWindow === undefined) {
    return {
      label: stale ? "Context unavailable - stale" : "Context unavailable",
      percent: null,
      critical: false,
      title: context?.message ?? "Context usage is unavailable for interactive tmux sessions."
    };
  }

  const percent = clampPercent(context.usedPercent);
  const staleSuffix = stale ? " - stale" : "";
  return {
    label: `${formatTokenCount(context.usedTokens ?? 0)} / ${formatTokenCount(context.modelContextWindow)} · ${percent.toFixed(1)}%${staleSuffix}`,
    percent,
    critical: percent >= 90,
    title: `${formatTokenCount(context.usedTokens ?? 0)} of ${formatTokenCount(context.modelContextWindow)} tokens used${staleSuffix}`
  };
}

export function completedTurnsDisplay(usage: SessionUsageSummary | undefined, stale: boolean): { label: string; title: string } {
  const turns = usage?.turns;
  if (!turns || turns.state !== "available") {
    return {
      label: stale ? "Turns unavailable - stale" : "Turns unavailable",
      title: turns?.message ?? "Completed-turn telemetry is unavailable for interactive tmux sessions."
    };
  }
  return {
    label: `${turns.completedTurns}${stale ? " - stale" : ""}`,
    title: `Completed turns: ${turns.completedTurns}${stale ? " - stale" : ""}`
  };
}

export function accountUsageDisplay(account: AccountUsageSummary, stale: boolean): { label: string; title: string } {
  if (account.state !== "available") {
    return {
      label: stale ? "Unavailable - stale" : "Unavailable",
      title: account.message ?? "Structured account usage telemetry unavailable"
    };
  }
  return {
    label: `${account.label}${account.periodLabel ? ` · ${account.periodLabel}` : ""}${stale ? " - stale" : ""}`,
    title: account.updatedAt ? `Updated ${account.updatedAt}` : account.label
  };
}

export function formatTokenCount(tokens: number): string {
  if (!Number.isFinite(tokens)) return "0";
  if (tokens >= 1_000_000) return `${trimTrailingZero((tokens / 1_000_000).toFixed(1))}M`;
  if (tokens >= 1_000) return `${trimTrailingZero((tokens / 1_000).toFixed(1))}K`;
  return String(Math.max(0, Math.round(tokens)));
}

function clampPercent(percent: number): number {
  if (!Number.isFinite(percent)) return 0;
  return Math.max(0, Math.min(100, percent));
}

function trimTrailingZero(value: string): string {
  return value.endsWith(".0") ? value.slice(0, -2) : value;
}
