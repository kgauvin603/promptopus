import assert from "node:assert/strict";
import test from "node:test";
import { buildRemoteTmuxCodexCommand } from "../src/sessions/adapters/SshTmuxCodexAdapter.js";
import { buildLocalCodexShellCommand } from "../src/sessions/adapters/LocalTmuxCodexAdapter.js";
import { parseClaudeCommand } from "../src/utils/safeNames.js";

test("Claude Code commands accept only the claude executable and safe arguments", () => {
  assert.deepEqual(parseClaudeCommand("claude --model sonnet"), ["claude", "--model", "sonnet"]);
  assert.deepEqual(parseClaudeCommand("/opt/homebrew/bin/claude --model opus"), ["/opt/homebrew/bin/claude", "--model", "opus"]);
  assert.throws(() => parseClaudeCommand("codex"), /must be claude/);
  assert.throws(() => parseClaudeCommand("claude; rm -rf /"), /Unsafe claude command token/);
});

test("Claude tmux launch commands do not receive Codex telemetry or TUI options", () => {
  const remote = buildRemoteTmuxCodexCommand("/home/you/projects/app", "claude-test", "claude --model sonnet", undefined, { animations: "false", pet: "disabled" }, undefined, undefined, "claude");
  const local = buildLocalCodexShellCommand("/Users/you/Projects/app", "claude --model sonnet", undefined, "", { animations: "false", pet: "disabled" }, "ws://127.0.0.1:1234", "claude");
  assert.match(remote, /claude/);
  assert.doesNotMatch(remote, /--remote|tui\.animations|tui\.pet/);
  assert.match(local, /claude/);
  assert.doesNotMatch(local, /--remote|tui\.animations|tui\.pet/);
});
