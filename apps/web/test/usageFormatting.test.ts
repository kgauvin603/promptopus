import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import type { AccountUsageSummary, SessionUsageSummary } from "@promptopus/shared/protocol";
import { accountUsageDisplay, completedTurnsDisplay, contextUsageDisplay, formatTokenCount } from "../src/usage/usageFormatting.js";

test("context usage displays available percentage and critical state", () => {
  const display = contextUsageDisplay(sessionUsage(72), false);
  assert.equal(display.label, "72 / 100 · 72.0%");
  assert.equal(display.percent, 72);
  assert.equal(display.critical, false);

  const critical = contextUsageDisplay(sessionUsage(90), false);
  assert.equal(critical.label, "90 / 100 · 90.0%");
  assert.equal(critical.critical, true);
});

test("missing context window shows Context unavailable", () => {
  const display = contextUsageDisplay({
    sessionId: "s1",
    context: { state: "unavailable", message: "Context unavailable" },
    turns: { state: "available", completedTurns: 1 }
  }, false);
  assert.equal(display.label, "Context unavailable");
  assert.equal(display.percent, null);
});

test("disconnected values are marked stale", () => {
  assert.equal(contextUsageDisplay(sessionUsage(50), true).label, "50 / 100 · 50.0% - stale");
  assert.equal(completedTurnsDisplay(sessionUsage(50), true).label, "46 - stale");
  assert.equal(accountUsageDisplay(accountUsage(), true).label, "3.2M tokens this week · Jul 13 - Jul 19 - stale");
});

test("token counts format compactly", () => {
  assert.equal(formatTokenCount(500), "500");
  assert.equal(formatTokenCount(3_200), "3.2K");
  assert.equal(formatTokenCount(3_200_000), "3.2M");
});

test("usage UI avoids rate, quota, plan, and upgrade language", () => {
  const appSource = readFileSync(fileURLToPath(new URL("../src/App.tsx", import.meta.url)), "utf8");
  const paneSource = readFileSync(fileURLToPath(new URL("../src/components/TerminalPane.tsx", import.meta.url)), "utf8");
  const usageSource = readFileSync(fileURLToPath(new URL("../src/usage/usageFormatting.ts", import.meta.url)), "utf8");
  assert.doesNotMatch([appSource, paneSource, usageSource].join("\n"), /rate limit|quota|plan limit|upgrade/i);
});

function sessionUsage(percent: number): SessionUsageSummary {
  return {
    sessionId: "s1",
    threadId: "thread-1",
    context: {
      state: "available",
      threadId: "thread-1",
      usedTokens: percent,
      modelContextWindow: 100,
      usedPercent: percent
    },
    turns: {
      state: "available",
      threadId: "thread-1",
      completedTurns: 46
    }
  };
}

function accountUsage(): AccountUsageSummary {
  return {
    state: "available",
    label: "3.2M tokens this week",
    totalTokens: 3_200_000,
    periodLabel: "Jul 13 - Jul 19"
  };
}
