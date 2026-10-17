import assert from "node:assert/strict";
import test from "node:test";
import { CodexUsageTelemetry, normalizeAccountUsage } from "../src/telemetry/codexUsageTelemetry.js";
import { threadIdFromTuiResumeRequest } from "../src/telemetry/LocalAppServerTelemetry.js";
import type { SessionSummary } from "@promptopus/shared/protocol";

test("resume requests provide the exact TUI thread for local telemetry mapping", () => {
  assert.equal(
    threadIdFromTuiResumeRequest(JSON.stringify({ method: "thread/resume", params: { threadId: "thread-resumed-1" } })),
    "thread-resumed-1"
  );
  assert.equal(threadIdFromTuiResumeRequest(JSON.stringify({ method: "thread/resume", params: {} })), undefined);
  assert.equal(threadIdFromTuiResumeRequest(JSON.stringify({ method: "thread/start", params: { threadId: "thread-new" } })), undefined);
  assert.equal(threadIdFromTuiResumeRequest("not json"), undefined);
});

test("telemetry records context and completed turns only for the mapped TUI thread", () => {
  const telemetry = new CodexUsageTelemetry({ enabled: true, accountUsageRefreshMinutes: 10 });
  telemetry.mapSessionToThread("s1", "thread-1");
  telemetry.handleStructuredEvent("s1", {
    kind: "thread",
    method: "thread/tokenUsage/updated",
    summary: "usage",
    // This is the native App Server notification payload. In particular,
    // modelContextWindow is nested under tokenUsage, not beside it.
    details: { params: { threadId: "thread-1", turnId: "turn-1", tokenUsage: { last: { totalTokens: 50_000 }, modelContextWindow: 100_000 } } }
  });
  telemetry.handleStructuredEvent("s1", { kind: "turn", method: "promptopus/turn/submitted", summary: "submitted", details: { params: { threadId: "thread-1", turnId: "turn-1" } } });
  telemetry.handleStructuredEvent("s1", { kind: "turn", method: "turn/completed", summary: "turn", details: { params: { threadId: "thread-1", turn: { id: "turn-1", status: "completed" } } } });
  telemetry.handleStructuredEvent("s1", { kind: "turn", method: "turn/completed", summary: "turn", details: { params: { threadId: "other-thread", turn: { id: "turn-2", status: "completed" } } } });
  const usage = telemetry.snapshot([session("s1")]).sessions.s1;
  assert.equal(telemetry.configuration.telemetryMethods.threadTokenUsageUpdated, true);
  assert.equal(usage.context.usedPercent, (50_000 - 12_000) / (100_000 - 12_000) * 100);
  assert.equal(usage.turns.completedTurns, 1);
});

test("a structured user item authorizes one completed turn without counting failures or replay", () => {
  const telemetry = new CodexUsageTelemetry({ enabled: true, accountUsageRefreshMinutes: 10 });
  telemetry.mapSessionToThread("s1", "thread-1");
  const event = (method: string, turnId: string, status = "completed") => ({ kind: "turn" as const, method, summary: method, details: { params: { threadId: "thread-1", turnId, item: { type: "userMessage" }, turn: { id: turnId, status } } } });
  telemetry.handleStructuredEvent("s1", event("item/completed", "turn-1"));
  telemetry.handleStructuredEvent("s1", event("turn/completed", "turn-1"));
  telemetry.handleStructuredEvent("s1", event("turn/completed", "turn-1"));
  telemetry.handleStructuredEvent("s1", event("item/completed", "turn-2"));
  telemetry.handleStructuredEvent("s1", event("turn/completed", "turn-2", "failed"));
  telemetry.handleStructuredEvent("s1", event("item/completed", "turn-3"));
  telemetry.handleStructuredEvent("s1", event("turn/completed", "turn-3", "interrupted"));
  assert.equal(telemetry.snapshot([session("s1")]).sessions.s1.turns.completedTurns, 1);
});

test("observer counts a completed agent reply but excludes compaction-only work", () => {
  const telemetry = new CodexUsageTelemetry({ enabled: true, accountUsageRefreshMinutes: 10 });
  telemetry.mapSessionToThread("s1", "thread-1");
  const complete = (id: string, items: { type: string }[]) => telemetry.handleStructuredEvent("s1", { kind: "turn", method: "turn/completed", summary: "turn", details: { params: { threadId: "thread-1", turn: { id, status: "completed", items } } } });
  assert.equal(complete("turn-1", [{ type: "agentMessage" }]), true);
  telemetry.handleStructuredEvent("s1", { kind: "turn", method: "item/completed", summary: "reply", details: { params: { threadId: "thread-1", turnId: "turn-4", item: { type: "agentMessage" } } } });
  assert.equal(complete("turn-4", []), true);
  assert.equal(complete("turn-2", [{ type: "contextCompaction" }]), false);
  assert.equal(complete("turn-3", []), false);
  assert.equal(complete("turn-1", [{ type: "agentMessage" }]), false);
  assert.equal(telemetry.snapshot([session("s1")]).sessions.s1.turns.completedTurns, 2);
});

test("account usage refresh is one global in-flight request", async () => {
  let calls = 0;
  const telemetry = new CodexUsageTelemetry({
    enabled: true,
    accountUsageRefreshMinutes: 10,
    accountUsageProvider: {
      async readAccountUsage() {
        calls += 1;
        await new Promise((resolve) => setTimeout(resolve, 20));
        return { dailyUsageBuckets: [{ startDate: "2026-07-19", tokens: 3_200_000 }], summary: {} };
      }
    }
  });

  await Promise.all([telemetry.refreshAccountUsage(), telemetry.refreshAccountUsage(), telemetry.refreshAccountUsage()]);
  assert.equal(calls, 1);
  assert.equal(telemetry.accountRequestsForTests, 1);
  assert.equal(telemetry.snapshot([]).account.label, "3.2M tokens this week");
});

test("unsupported account usage returns unavailable without inventing session values", async () => {
  const telemetry = new CodexUsageTelemetry({ enabled: true, accountUsageRefreshMinutes: 10 });
  await telemetry.refreshAccountUsage();
  const snapshot = telemetry.snapshot([session("s1")]);
  assert.equal(snapshot.account.state, "unavailable");
  assert.equal(snapshot.sessions.s1.context.state, "unavailable");
  assert.equal(snapshot.sessions.s1.turns.completedTurns, 0);
});

test("account usage normalization excludes rate and quota fields from display", () => {
  const usage = normalizeAccountUsage({
    dailyUsageBuckets: [
      { startDate: "2026-07-13", tokens: 1_000_000 },
      { startDate: "2026-07-19", tokens: 2_200_000 }
    ],
    summary: { lifetimeTokens: 9_000_000 }
  });
  assert.equal(usage.label, "3.2M tokens this week");
  assert.doesNotMatch(usage.label, /rate|quota|limit|upgrade/i);
});

function session(id: string): SessionSummary {
  return {
    id, name: id, hostId: "host-1", hostLabel: "Host", cwd: "/tmp", tmuxName: `tmux-${id}`,
    adapter: "local-tmux-codex", status: "connected", createdAt: "2026-07-19T00:00:00.000Z", updatedAt: "2026-07-19T00:00:00.000Z"
  };
}
