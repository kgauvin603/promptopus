import test from "node:test";
import assert from "node:assert/strict";
import { claudeHistoryPath, parseClaudeHistory } from "../src/telemetry/ClaudeHistoryTelemetry.js";

const SESSION_ID = "11111111-2222-4333-8444-555555555555";

test("Claude history telemetry retains only usage metadata and deduplicates replayed entries", () => {
  const entry = {
    type: "assistant",
    sessionId: SESSION_ID,
    uuid: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
    timestamp: "2026-10-17T12:00:00.000Z",
    message: {
      content: [{ type: "text", text: "This private answer must never be retained by telemetry." }],
      stop_reason: "end_turn",
      usage: { input_tokens: 10, cache_read_input_tokens: 20, cache_creation_input_tokens: 30, output_tokens: 40 }
    }
  };
  const snapshot = parseClaudeHistory(`${JSON.stringify(entry)}\n${JSON.stringify(entry)}\n`, SESSION_ID);
  assert.equal(snapshot.completedTurns, 1);
  assert.equal(snapshot.inputTokens, 10);
  assert.equal(snapshot.cachedInputTokens, 50);
  assert.equal(snapshot.outputTokens, 40);
  assert.equal(snapshot.cumulativeTokens, 100);
  assert.deepEqual(Object.keys(snapshot).sort(), ["activeContextTokens", "cachedInputTokens", "completedTurnKeys", "completedTurns", "cumulativeTokens", "inputTokens", "outputTokens", "sessionId", "updatedAt"]);
});

test("Claude history file locations are scoped to the project and native UUID", () => {
  assert.equal(
    claudeHistoryPath("/Users/keithgauvin/Projects/promptopus", SESSION_ID, "/home/tester"),
    `/home/tester/.claude/projects/-Users-keithgauvin-Projects-promptopus/${SESSION_ID}.jsonl`
  );
});
