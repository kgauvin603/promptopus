import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  appendPausedOutput,
  canAutoAttachSession,
  canAttachSession,
  canTerminateSession,
  DEFAULT_TERMINAL_SIZE,
  emptyPausedOutputBuffer,
  sessionInfoText,
  selectFocusedSessionId,
  terminalSizeOrDefault,
  terminalSizesEqual,
  validTerminalSizeOrNull
} from "../src/components/terminalPaneState.js";
import {
  DEFAULT_MAX_LIVE_SESSIONS,
  isAtLiveSessionLimit,
  isLiveWorkbenchSession,
  isWorkbenchPanelStorageKey,
  liveWorkbenchSessionCount,
  maxLiveSessionsMessage,
  workbenchPanelStorageKey
} from "../src/components/workbenchState.js";

test("selectFocusedSessionId preserves focus when the session still exists", () => {
  assert.equal(selectFocusedSessionId("s2", ["s1", "s2", "s3"]), "s2");
});

test("selectFocusedSessionId falls back to the first session", () => {
  assert.equal(selectFocusedSessionId("missing", ["s1", "s2"]), "s1");
  assert.equal(selectFocusedSessionId(null, ["s1", "s2"]), "s1");
  assert.equal(selectFocusedSessionId("missing", []), null);
});

test("appendPausedOutput keeps a bounded buffer and counts dropped chunks", () => {
  let buffer = emptyPausedOutputBuffer();
  buffer = appendPausedOutput(buffer, "one", 2);
  buffer = appendPausedOutput(buffer, "two", 2);
  buffer = appendPausedOutput(buffer, "three", 2);

  assert.deepEqual(buffer.chunks, ["two", "three"]);
  assert.equal(buffer.droppedChunks, 1);
});

test("terminal sizing helpers enforce production bounds and fallback defaults", () => {
  assert.deepEqual(validTerminalSizeOrNull({ cols: 20, rows: 5 }), { cols: 20, rows: 5 });
  assert.deepEqual(validTerminalSizeOrNull({ cols: 500, rows: 200 }), { cols: 500, rows: 200 });
  assert.equal(validTerminalSizeOrNull({ cols: 19, rows: 24 }), null);
  assert.equal(validTerminalSizeOrNull({ cols: 120, rows: 4 }), null);
  assert.equal(validTerminalSizeOrNull({ cols: 501, rows: 32 }), null);
  assert.equal(validTerminalSizeOrNull({ cols: 120, rows: 201 }), null);
  assert.equal(validTerminalSizeOrNull({ cols: 120.5, rows: 32 }), null);
  assert.deepEqual(terminalSizeOrDefault({ cols: 0, rows: 0 }), DEFAULT_TERMINAL_SIZE);
  assert.equal(terminalSizesEqual({ cols: 120, rows: 32 }, { cols: 120, rows: 32 }), true);
  assert.equal(terminalSizesEqual({ cols: 120, rows: 32 }, { cols: 121, rows: 32 }), false);
});

test("attach and terminate eligibility follow session status and socket state", () => {
  assert.equal(canAttachSession("connected", true), true);
  assert.equal(canAttachSession("detached", true), true);
  assert.equal(canAttachSession("stale", true), true);
  assert.equal(canAttachSession("error", true), false);
  assert.equal(canAttachSession("exited", true), false);
  assert.equal(canAttachSession("connected", false), false);

  assert.equal(canAutoAttachSession("connected", true), true);
  assert.equal(canAutoAttachSession("stale", true), false);

  assert.equal(canTerminateSession("connected"), true);
  assert.equal(canTerminateSession("error"), true);
  assert.equal(canTerminateSession("stale"), false);
  assert.equal(canTerminateSession("exited"), false);
});

test("workbench live session counting enforces the configured six-session UI cap", () => {
  const sessions = [
    { status: "connecting" as const },
    { status: "connected" as const },
    { status: "saving-resume" as const },
    { status: "detached" as const },
    { status: "stale" as const },
    { status: "error" as const },
    { status: "exited" as const },
    { status: "deleted" as const }
  ];

  assert.equal(liveWorkbenchSessionCount(sessions), 4);
  assert.equal(isLiveWorkbenchSession({ status: "stale" }), false);
  assert.equal(DEFAULT_MAX_LIVE_SESSIONS, 6);
  assert.equal(isAtLiveSessionLimit(6, DEFAULT_MAX_LIVE_SESSIONS), true);
  assert.equal(isAtLiveSessionLimit(5, DEFAULT_MAX_LIVE_SESSIONS), false);
  assert.equal(maxLiveSessionsMessage(DEFAULT_MAX_LIVE_SESSIONS), "Maximum 6 live terminal sessions reached. Save & close, delete, or kill a session before starting another.");
});

test("workbench localStorage keys are limited to UI panel preferences", () => {
  const key = workbenchPanelStorageKey("start-session");
  assert.equal(key, "codex-mux.ui.panel.start-session.open");
  assert.equal(isWorkbenchPanelStorageKey(key), true);
  assert.equal(isWorkbenchPanelStorageKey("codex-mux.owner-token"), false);
  assert.equal(isWorkbenchPanelStorageKey("codex-mux.private-key"), false);
});

test("App source renders the terminal grid before setup panels", () => {
  const appSource = readFileSync(fileURLToPath(new URL("../src/App.tsx", import.meta.url)), "utf8");
  assert.ok(appSource.indexOf("<TerminalGrid") > -1);
  assert.ok(appSource.indexOf("<SessionCreateForm") > -1);
  assert.ok(appSource.indexOf("<TerminalGrid") < appSource.indexOf("<SessionCreateForm"));
  assert.doesNotMatch(appSource, /Mock session|Mock Local|UI smoke test/);
});

test("start form gives exact resume-name guidance for same target cwd", () => {
  const source = readFileSync(fileURLToPath(new URL("../src/components/SessionCreateForm.tsx", import.meta.url)), "utf8");
  assert.match(source, /Resume memory exists for this target\/CWD with session name/);
  assert.match(source, /Use that exact name to resume, or start fresh/);
});

test("resume memory panel can clear not-captured entries without deleting available memory", () => {
  const source = readFileSync(fileURLToPath(new URL("../src/components/ResumeMemoryPanel.tsx", import.meta.url)), "utf8");
  assert.match(source, /Clear all not-captured/);
  assert.match(source, /Available resume memory will be preserved/);
  assert.match(source, /availableMemory/);
  assert.match(source, /notCapturedMemory/);
});

test("session info text includes copyable production identifiers", () => {
  const text = sessionInfoText({
    id: "session-1",
    name: "Main Codex",
    hostId: "devbox",
    hostLabel: "Dev Box",
    cwd: "/home/you/project",
    tmuxName: "codex-mux-devbox-main",
    adapter: "ssh-tmux-codex",
    status: "stale",
    createdAt: "2026-06-09T10:00:00.000Z",
    updatedAt: "2026-06-09T10:05:00.000Z",
    errorMessage: "Attach to reconnect"
  });

  assert.match(text, /Name: Main Codex/);
  assert.match(text, /Host: Dev Box \(devbox\)/);
  assert.match(text, /CWD: \/home\/you\/project/);
  assert.match(text, /tmux: codex-mux-devbox-main/);
  assert.match(text, /Status: stale/);
  assert.match(text, /Last error: Attach to reconnect/);
});

test("web source does not use page-level auto-scroll APIs for terminal output", () => {
  const sourceRoot = fileURLToPath(new URL("../src", import.meta.url));
  const bannedPatterns = [
    /window\.scrollTo/,
    /scrollIntoView/,
    /document\.body\.scrollTop/,
    /document\.documentElement\.scrollTop/,
    /autoScroll/,
    /floating/
  ];

  for (const file of listSourceFiles(sourceRoot)) {
    const source = readFileSync(file, "utf8");
    for (const pattern of bannedPatterns) {
      assert.doesNotMatch(source, pattern, `${path.relative(sourceRoot, file)} contains ${pattern}`);
    }
  }
});

function listSourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir)) {
    const fullPath = path.join(dir, entry);
    const stats = statSync(fullPath);
    if (stats.isDirectory()) {
      files.push(...listSourceFiles(fullPath));
    } else if (/\.(css|tsx?|jsx?)$/.test(entry)) {
      files.push(fullPath);
    }
  }
  return files;
}
