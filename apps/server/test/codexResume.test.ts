import assert from "node:assert/strict";
import test from "node:test";
import {
  appendRollingOutputBuffer,
  normalizeTerminalText,
  parseCodexResumeOutput,
  parseExternalCodexSessionId,
  parseSafeResumeArg,
  resumeMemoryId,
  stripAnsi
} from "../src/sessions/codexResume.js";

test("Codex resume parser strips ANSI and parses common resume command formats", () => {
  const cases = [
    "codex resume test-session-123",
    "Resume with: codex resume test-session-123",
    "To resume, run: codex resume test-session-123",
    "Resume this session with `codex resume test-session-123`",
    "\u001b[32mTo resume, run: codex resume test-session-123\u001b[0m"
  ];

  for (const value of cases) {
    const parsed = parseCodexResumeOutput(value);
    assert.equal(parsed?.strategy, "session-id");
    assert.equal(parsed?.resumeArg, "test-session-123");
    assert.equal(parsed?.displayResumeCommand, "codex resume test-session-123");
  }
});

test("Codex resume parser handles resume id lines and rejects unsafe args", () => {
  assert.equal(parseCodexResumeOutput("resume id: safe_123:/thread")?.resumeArg, "safe_123:/thread");
  assert.equal(parseCodexResumeOutput("resume id\nsafe-456")?.resumeArg, "safe-456");
  assert.equal(parseSafeResumeArg("$(touch-pwned)"), null);
  assert.equal(parseSafeResumeArg("abc;rm"), null);
  assert.equal(parseSafeResumeArg("abc def"), null);
});

test("terminal normalization and rolling buffer are bounded", () => {
  assert.equal(stripAnsi("\u001b[31mred\u001b[0m"), "red");
  assert.equal(normalizeTerminalText("a\r\nb\rc"), "a\nb\nc");
  const buffer = appendRollingOutputBuffer("a".repeat(100), "b".repeat(100), 64);
  assert.ok(Buffer.byteLength(buffer, "utf8") <= 64);
  assert.ok(buffer.endsWith("b".repeat(32)));
});

test("resume memory key is scoped by host cwd and session name", () => {
  const one = resumeMemoryId({ hostId: "devbox", cwd: "/home/opc/projects", sessionName: "Test-1" });
  const same = resumeMemoryId({ hostId: "devbox", cwd: "/home/opc/projects", sessionName: "Test-1" });
  const otherCwd = resumeMemoryId({ hostId: "devbox", cwd: "/home/opc/other", sessionName: "Test-1" });
  const otherName = resumeMemoryId({ hostId: "devbox", cwd: "/home/opc/projects", sessionName: "Test-2" });
  assert.equal(one, same);
  assert.notEqual(one, otherCwd);
  assert.notEqual(one, otherName);
});

test("external Codex session id import accepts UUIDs and exact resume commands", () => {
  const id = "00000000-0000-0000-0000-000000000000";
  assert.deepEqual(parseExternalCodexSessionId(id), {
    strategy: "session-id",
    resumeArg: id,
    displayResumeCommand: `codex resume ${id}`,
    resumeArgPreview: "00000000...0000"
  });
  assert.equal(parseExternalCodexSessionId(` codex resume ${id} `).resumeArg, id);
});

test("external Codex session id import rejects command injection and unsafe text", () => {
  const id = "00000000-0000-0000-0000-000000000000";
  const unsafe = [
    "",
    `codex resume ${id}; rm -rf /`,
    `codex resume ${id}\nwhoami`,
    `codex resume "${id}"`,
    `codex resume ${id} $(whoami)`,
    `codex resume ${id} && whoami`,
    `echo ${id}`,
    `${id};`,
    `${id} extra`
  ];

  for (const value of unsafe) {
    assert.throws(() => parseExternalCodexSessionId(value));
  }
});
