import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { telemetryFlag } from "../src/config/env.js";
import { CodexUsageTelemetry } from "../src/telemetry/codexUsageTelemetry.js";
import { SessionTrace } from "../src/telemetry/SessionTrace.js";
import type { StructuredProcessEvent } from "../src/sessions/TerminalProcess.js";

test("telemetry settings default on and only explicit false or zero disable", () => {
  for (const name of ["PROMPTOPUS_TELEMETRY_ENABLED", "PROMPTOPUS_TRACING_ENABLED", "PROMPTOPUS_TURN_COUNT_ENABLED", "PROMPTOPUS_TOKEN_COUNT_ENABLED"]) {
    assert.equal(telemetryFlag(name, undefined), true);
    assert.equal(telemetryFlag(name, "true"), true);
    assert.equal(telemetryFlag(name, "1"), true);
    assert.equal(telemetryFlag(name, "false"), false);
    assert.equal(telemetryFlag(name, "0"), false);
    assert.equal(telemetryFlag(name, "unexpected"), true);
  }
});

test("completed user turns deduplicate and failed or interrupted turns do not count", () => {
  const telemetry = new CodexUsageTelemetry({ enabled: true, accountUsageRefreshMinutes: 10 });
  telemetry.mapSessionToThread("session-1", "thread-1");
  const emit = (method: string, threadId: string, turnId: string, status?: string, error?: string) => telemetry.handleStructuredEvent("session-1", { kind: "turn", method, summary: method, details: { params: { threadId, turnId, turn: { id: turnId, status, error } } } } as StructuredProcessEvent);
  emit("promptopus/turn/submitted", "thread-1", "turn-1");
  assert.equal(emit("turn/completed", "thread-1", "turn-1", "completed"), true);
  assert.equal(emit("turn/completed", "thread-1", "turn-1", "completed"), false);
  emit("promptopus/turn/submitted", "thread-1", "turn-2");
  emit("turn/failed", "thread-1", "turn-2", "failed");
  assert.equal(emit("turn/completed", "thread-1", "turn-2", "completed"), false);
  emit("promptopus/turn/submitted", "thread-1", "turn-3");
  assert.equal(emit("turn/completed", "thread-1", "turn-3", "interrupted"), false);
  emit("promptopus/turn/submitted", "other-thread", "turn-4");
  assert.equal(emit("turn/completed", "other-thread", "turn-4", "completed"), false);
  assert.equal(telemetry.sessionState("session-1")?.completedTurns, 1);
  assert.equal(telemetry.handleStructuredEvent("session-1", { kind: "turn", method: "turn/completed", summary: "completed", details: { params: { threadId: "thread-1", turn: { id: "turn-5", status: "completed", items: [{ type: "userMessage", content: [] }] } } } }), true);
  assert.equal(telemetry.sessionState("session-1")?.completedTurns, 2);
  const restored = telemetry.sessionState("session-1");
  const next = new CodexUsageTelemetry({ enabled: true, accountUsageRefreshMinutes: 10 });
  next.mapSessionToThread("session-1", "thread-1", restored);
  assert.equal(next.sessionState("session-1")?.completedTurns, 2);
  assert.equal(next.handleStructuredEvent("session-1", { kind: "turn", method: "turn/completed", summary: "replay", details: { params: { threadId: "thread-1", turn: { id: "turn-1", status: "completed" } } } }), false);
});

test("context uses active last usage, never cumulative totals or missing values", () => {
  const telemetry = new CodexUsageTelemetry({ enabled: true, accountUsageRefreshMinutes: 10 });
  telemetry.mapSessionToThread("session-1", "thread-1");
  const session = { id: "session-1", name: "test", hostId: "host-1", hostLabel: "Host", cwd: "/tmp", tmuxName: "test", adapter: "local-tmux-codex" as const, status: "connected" as const, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  telemetry.handleStructuredEvent("session-1", { kind: "thread", method: "thread/tokenUsage/updated", summary: "usage", details: { params: { threadId: "thread-1", tokenUsage: { last: { totalTokens: 12_300 }, total: { totalTokens: 900_000 }, modelContextWindow: 128_000 } } } });
  assert.equal(telemetry.snapshot([session]).sessions["session-1"]?.context.usedPercent, 300 / 116_000 * 100);
  assert.equal(telemetry.snapshot([session]).sessions["session-1"]?.context.cumulativeTokens, 900_000);
  telemetry.handleStructuredEvent("session-1", { kind: "thread", method: "thread/tokenUsage/updated", summary: "invalid", details: { params: { threadId: "thread-1", tokenUsage: { total: { totalTokens: 900_000 }, modelContextWindow: 128_000 } } } });
  assert.equal(telemetry.snapshot([session]).sessions["session-1"]?.context.state, "unavailable");
});

test("trace rotates and records only allowlisted sanitized fields", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "promptopus-trace-test-"));
  try {
    const trace = new SessionTrace(dir, 180, 7);
    for (let i = 0; i < 8; i++) trace.write({ sessionId: "session-123", adapter: "local", method: "turn/completed", turnId: `turn-${i}`, error: "secret prompt and bearer token" });
    assert.equal(fs.existsSync(path.join(dir, "session-123.1.jsonl")), true);
    const contents = fs.readdirSync(dir).map((name) => fs.readFileSync(path.join(dir, name), "utf8")).join("\n");
    assert.doesNotMatch(contents, /secret prompt|bearer token/);
    assert.match(contents, /turn\/completed/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("six simultaneous mapped sessions keep context and turns independent", () => {
  const telemetry = new CodexUsageTelemetry({ enabled: true, accountUsageRefreshMinutes: 10 });
  const sessions = Array.from({ length: 6 }, (_, index) => ({ id: `session-${index}`, name: `session-${index}`, hostId: "host-1", hostLabel: "Host", cwd: "/tmp", tmuxName: `tmux-${index}`, adapter: "local-tmux-codex" as const, status: "connected" as const, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }));
  for (let index = 0; index < 6; index++) {
    const sessionId = `session-${index}`;
    const threadId = `thread-${index}`;
    telemetry.mapSessionToThread(sessionId, threadId);
    telemetry.handleStructuredEvent(sessionId, { kind: "turn", method: "promptopus/turn/submitted", summary: "submitted", details: { params: { threadId, turnId: `turn-${index}` } } });
    telemetry.handleStructuredEvent(sessionId, { kind: "turn", method: "turn/completed", summary: "completed", details: { params: { threadId, turn: { id: `turn-${index}`, status: "completed" } } } });
    telemetry.handleStructuredEvent(sessionId, { kind: "thread", method: "thread/tokenUsage/updated", summary: "usage", details: { params: { threadId, tokenUsage: { last: { totalTokens: 20_000 + index }, modelContextWindow: 128_000 } } } });
  }
  const snapshot = telemetry.snapshot(sessions);
  for (let index = 0; index < 6; index++) {
    assert.equal(snapshot.sessions[`session-${index}`]?.threadId, `thread-${index}`);
    assert.equal(snapshot.sessions[`session-${index}`]?.turns.completedTurns, 1);
    assert.equal(snapshot.sessions[`session-${index}`]?.context.usedTokens, 20_000 + index);
  }
});
