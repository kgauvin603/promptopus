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
  canRequestSaveAndClose,
  canSendPrompt,
  DEFAULT_TERMINAL_SIZE,
  emptyPausedOutputBuffer,
  shouldShowSaveAndClose,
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
  isWorkbenchSessionCollapseStorageKey,
  liveWorkbenchSessionCount,
  maxLiveSessionsMessage,
  workbenchPanelStorageKey,
  workbenchSessionCollapseStorageKey
} from "../src/components/workbenchState.js";
import { terminalSocketUrl } from "../src/hooks/useTerminalSocket.js";
import {
  DEFAULT_CODEX_CONTEXT_STATUS,
  DEFAULT_PROMPT_THRESHOLDS,
  buildReferencePrompt,
  defaultSpecificationFilename,
  evaluatePromptRisk,
  joinProjectRelativePath,
  normalizePromptThresholds,
  promptMetrics
} from "../src/prompt/promptSafety.js";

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

test("Save & close remains visible and disabled only for non-live Codex states", () => {
  assert.equal(shouldShowSaveAndClose({ adapter: "ssh-tmux-codex", status: "connected" }), true);
  assert.equal(shouldShowSaveAndClose({ adapter: "local-tmux-codex", status: "detached" }), true);
  assert.equal(shouldShowSaveAndClose({ adapter: "ssh-tmux-codex", status: "error" }), false);
  assert.equal(shouldShowSaveAndClose({ adapter: "ssh-tmux-codex", status: "exited" }), false);
  assert.equal(shouldShowSaveAndClose({ adapter: "ssh-tmux-codex", status: "deleted" }), false);
  assert.equal(shouldShowSaveAndClose({ adapter: "mock", status: "connected" }), false);

  assert.equal(canRequestSaveAndClose({ adapter: "ssh-tmux-codex", status: "connected" }, true), true);
  assert.equal(canRequestSaveAndClose({ adapter: "local-tmux-codex", status: "detached" }, true), true);
  assert.equal(canRequestSaveAndClose({ adapter: "ssh-tmux-codex", status: "saving-resume" }, true), false);
  assert.equal(canRequestSaveAndClose({ adapter: "ssh-tmux-codex", status: "connected" }, false), false);
});

test("Send prompt eligibility follows terminal input availability", () => {
  assert.equal(canSendPrompt({ status: "connected" }, true, true), true);
  assert.equal(canSendPrompt({ status: "connecting" }, true, true), true);
  assert.equal(canSendPrompt({ status: "detached" }, true, false), false);
  assert.equal(canSendPrompt({ status: "exited" }, true, true), false);
  assert.equal(canSendPrompt({ status: "deleted" }, true, true), false);
  assert.equal(canSendPrompt({ status: "error" }, true, true), false);
  assert.equal(canSendPrompt({ status: "connected" }, false, true), false);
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
  assert.equal(workbenchSessionCollapseStorageKey("session-1"), "codex-mux.ui.session.session-1.collapsed");
  assert.equal(isWorkbenchSessionCollapseStorageKey("codex-mux.ui.session.session-1.collapsed"), true);
  assert.equal(isWorkbenchPanelStorageKey("codex-mux.owner-token"), false);
  assert.equal(isWorkbenchSessionCollapseStorageKey("codex-mux.owner-token"), false);
  assert.equal(isWorkbenchPanelStorageKey("codex-mux.private-key"), false);
});

test("App source renders the terminal grid before setup panels", () => {
  const appSource = readFileSync(fileURLToPath(new URL("../src/App.tsx", import.meta.url)), "utf8");
  assert.ok(appSource.indexOf("<TerminalGrid") > -1);
  assert.ok(appSource.indexOf("<SessionCreateForm") > -1);
  assert.ok(appSource.indexOf("<TerminalGrid") < appSource.indexOf("<SessionCreateForm"));
  assert.doesNotMatch(appSource, /Mock session|Mock Local|UI smoke test/);
});

test("web app presents Promptopus branding and install icons", () => {
  const appSource = readFileSync(fileURLToPath(new URL("../src/App.tsx", import.meta.url)), "utf8");
  const authSource = readFileSync(fileURLToPath(new URL("../src/components/AuthGate.tsx", import.meta.url)), "utf8");
  const cssSource = readFileSync(fileURLToPath(new URL("../src/styles.css", import.meta.url)), "utf8");
  const htmlSource = readFileSync(fileURLToPath(new URL("../index.html", import.meta.url)), "utf8");

  assert.match(appSource, /<h1>Promptopus<\/h1>/);
  assert.match(appSource, /src="\/promptopus-icon-192\.png"/);
  assert.doesNotMatch(appSource, /local-only privileged infrastructure/i);
  assert.match(authSource, /<h1>Promptopus<\/h1>/);
  assert.match(cssSource, /\.promptopus-logo/);
  assert.doesNotMatch(cssSource, /\.security-mark/);
  assert.match(htmlSource, /<title>Promptopus<\/title>/);
  assert.match(htmlSource, /<meta name="theme-color" content="#C74634"/);
  assert.match(htmlSource, /href="\/favicon\.ico"/);
  assert.match(htmlSource, /href="\/favicon-32\.png"/);
  assert.match(htmlSource, /href="\/apple-touch-icon\.png"/);
  assert.match(htmlSource, /href="\/site\.webmanifest"/);
  assert.match(authSource, /TOKEN_KEY = "codex-mux-owner-token"/);

  for (const asset of [
    "favicon.ico",
    "favicon-16.png",
    "favicon-32.png",
    "favicon-48.png",
    "apple-touch-icon.png",
    "promptopus-icon-192.png",
    "promptopus-icon-512.png",
    "promptopus-icon-1024.png",
    "site.webmanifest"
  ]) {
    assert.equal(statSync(fileURLToPath(new URL(`../public/${asset}`, import.meta.url))).isFile(), true);
  }
});

test("management panels are top-aligned and do not stretch content to the bottom", () => {
  const cssSource = readFileSync(fileURLToPath(new URL("../src/styles.css", import.meta.url)), "utf8");

  assert.match(cssSource, /\.management-grid[\s\S]*align-items: start/);
  assert.match(cssSource, /\.management-grid[\s\S]*max-width: 100%/);
  assert.match(cssSource, /\.collapsible-panel[\s\S]*align-content: start/);
  assert.match(cssSource, /\.collapsible-panel[\s\S]*align-self: start/);
  assert.match(cssSource, /\.collapsible-content[\s\S]*position: static/);
  assert.match(cssSource, /\.collapsible-content[\s\S]*margin-top: 0/);
});

test("saved hosts are REST-loaded and not cleared by WebSocket reconnect", () => {
  const hookSource = readFileSync(fileURLToPath(new URL("../src/hooks/useTerminalSocket.ts", import.meta.url)), "utf8");
  const appSource = readFileSync(fileURLToPath(new URL("../src/App.tsx", import.meta.url)), "utf8");
  const formSource = readFileSync(fileURLToPath(new URL("../src/components/SessionCreateForm.tsx", import.meta.url)), "utf8");

  assert.match(hookSource, /await fetchHosts\(activeToken\)/);
  assert.match(hookSource, /setHosts\(nextHosts\)/);
  assert.doesNotMatch(hookSource, /setHosts\(message\.hosts\)/);
  assert.doesNotMatch(hookSource, /ws\.addEventListener\("close"[\s\S]*setHosts\(\[\]\)/);
  assert.match(appSource, /Saved hosts are still available; starting sessions requires the socket/);
  assert.match(formSource, /startDisabled = disabled \|\| !selectedHost \|\| atLiveSessionLimit/);
  assert.doesNotMatch(formSource, /disabled=\{disabled \|\| atLiveSessionLimit \|\| enabledHosts\.length === 0\}/);
});

test("unlock and reconnect trigger REST setup fetches and socket connection", () => {
  const hookSource = readFileSync(fileURLToPath(new URL("../src/hooks/useTerminalSocket.ts", import.meta.url)), "utf8");
  assert.match(hookSource, /useEffect\(\(\) => \{[\s\S]*await fetchHosts\(activeToken\)/);
  assert.match(hookSource, /connect\(\);/);
  assert.match(hookSource, /setSetupAttempt\(\(attempt\) => attempt \+ 1\)/);
  assert.match(hookSource, /setConnectionAttempt\(\(attempt\) => attempt \+ 1\)/);
});

test("production terminal WebSocket URL uses current page origin", () => {
  assert.equal(
    terminalSocketUrl("owner token", { protocol: "http:", host: "127.0.0.1:4321" }),
    "ws://127.0.0.1:4321/ws/terminal?token=owner%20token"
  );
  assert.equal(
    terminalSocketUrl("token", { protocol: "https:", host: "mux.example.test" }),
    "wss://mux.example.test/ws/terminal?token=token"
  );
});

test("setup panels consume shared REST state instead of refetching on render", () => {
  const hostsPanelSource = readFileSync(fileURLToPath(new URL("../src/components/SavedHostsPanel.tsx", import.meta.url)), "utf8");
  const keysPanelSource = readFileSync(fileURLToPath(new URL("../src/components/SshKeysPanel.tsx", import.meta.url)), "utf8");

  assert.doesNotMatch(hostsPanelSource, /fetchSshKeys|fetchLocalProjects/);
  assert.doesNotMatch(keysPanelSource, /fetchSshKeys/);
  assert.match(hostsPanelSource, /sshKeys: SshKeySummary\[\]/);
  assert.match(hostsPanelSource, /localProjects: LocalProjectSummary\[\]/);
  assert.match(keysPanelSource, /keys: SshKeySummary\[\]/);
});

test("discovered local project action saves a usable local target", () => {
  const source = readFileSync(fileURLToPath(new URL("../src/components/SavedHostsPanel.tsx", import.meta.url)), "utf8");

  assert.match(source, /const saved = await saveHost\(token, buildPayload\(nextForm\)\)/);
  assert.match(source, /It is now available in Start session/);
  assert.match(source, /project\.allowlisted \? "Edit target" : "Use project"/);
  assert.match(source, /return cleaned\.endsWith\("-local"\) \? cleaned : `\$\{cleaned\}-local`/);
});

test("WebSocket diagnostics distinguish reconnect, auth failure, and unavailable backend", () => {
  const hookSource = readFileSync(fileURLToPath(new URL("../src/hooks/useTerminalSocket.ts", import.meta.url)), "utf8");
  assert.match(hookSource, /auth-failed/);
  assert.match(hookSource, /backend-unavailable/);
  assert.match(hookSource, /Socket authentication failed\. Lock\/unlock with the current owner token\./);
  assert.match(hookSource, /Terminal socket unavailable\. Backend may be restarting\./);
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

test("terminal pane source keeps primary Save & close and Send prompt actions visible", () => {
  const source = readFileSync(fileURLToPath(new URL("../src/components/TerminalPane.tsx", import.meta.url)), "utf8");
  assert.match(source, /Save & close/);
  assert.match(source, /Sends \/quit to Codex, saves resume memory, and closes the session\./);
  assert.match(source, /Send prompt/);
  assert.match(source, /requestSaveAndCloseSession|onSaveAndClose/);
});

test("terminal pane renders Redwood session identity structure and truncation titles", () => {
  const source = readFileSync(fileURLToPath(new URL("../src/components/TerminalPane.tsx", import.meta.url)), "utf8");
  assert.match(source, /terminal-identity-row/);
  assert.match(source, /session-icon/);
  assert.match(source, /title=\{props\.session\.name\}/);
  assert.match(source, /title=\{props\.session\.cwd\}/);
  assert.match(source, /title=\{props\.session\.tmuxName\}/);
});

test("Redwood layout CSS wraps action toolbar and truncates long session metadata", () => {
  const source = readFileSync(fileURLToPath(new URL("../src/styles.css", import.meta.url)), "utf8");
  assert.match(source, /--oracle-red: #c74634/);
  assert.match(source, /\.terminal-actions[\s\S]*flex-wrap: wrap/);
  assert.match(source, /\.terminal-title-block \{ min-width: 0/);
  assert.match(source, /\.terminal-meta dd[\s\S]*text-overflow: ellipsis/);
  assert.match(source, /\.terminal-card-header[\s\S]*grid-template-columns: minmax\(18rem, 1fr\) minmax\(18rem, auto\)/);
  assert.match(source, /@media \(max-width: 520px\)[\s\S]*\.terminal-actions button/);
});

test("terminal viewport is bounded and scrolls inside xterm instead of growing the page", () => {
  const cssSource = readFileSync(fileURLToPath(new URL("../src/styles.css", import.meta.url)), "utf8");
  const paneSource = readFileSync(fileURLToPath(new URL("../src/components/TerminalPane.tsx", import.meta.url)), "utf8");
  const gridSource = readFileSync(fileURLToPath(new URL("../src/components/TerminalGrid.tsx", import.meta.url)), "utf8");

  assert.match(cssSource, /--promptopus-terminal-height: 60vh/);
  assert.match(cssSource, /--promptopus-terminal-max-height: 760px/);
  assert.match(cssSource, /\.terminal-shell[\s\S]*height: clamp\(var\(--promptopus-terminal-min-height\), var\(--promptopus-terminal-height\), var\(--promptopus-terminal-max-height\)\)/);
  assert.match(cssSource, /\.terminal-host[\s\S]*height: 100%[\s\S]*overflow: hidden/);
  assert.match(cssSource, /\.terminal-card\.fullscreen[\s\S]*grid-template-rows: auto auto minmax\(0, 1fr\)/);
  assert.match(cssSource, /\.terminal-card\.collapsed \.terminal-shell[\s\S]*display: none/);
  assert.match(cssSource, /\.jump-to-latest/);
  assert.match(paneSource, /aria-expanded=\{!props\.collapsed\}/);
  assert.match(paneSource, /Jump to latest/);
  assert.match(paneSource, /scrollToBottom/);
  assert.match(paneSource, /getBoundingClientRect\(\)/);
  assert.match(paneSource, /rect\.width <= 0 \|\| rect\.height <= 0/);
  assert.match(paneSource, /pendingResizePassesRef/);
  assert.match(paneSource, /resizeObserver\.observe\(container\)/);
  assert.match(paneSource, /resizeObserver\.observe\(shell\)/);
  assert.match(paneSource, /props\.layoutVersion/);
  assert.match(gridSource, /terminalLayoutStyle/);
  assert.match(gridSource, /layoutVersion/);
  assert.match(gridSource, /workbenchSessionCollapseStorageKey/);
});

test("Redwood status and saved-resume banner styles preserve non-color status cues", () => {
  const source = readFileSync(fileURLToPath(new URL("../src/styles.css", import.meta.url)), "utf8");
  assert.match(source, /\.status-connected,[\s\S]*\.status-attached,[\s\S]*\.status-resume/);
  assert.match(source, /\.status-exited, \.status-error/);
  assert.match(source, /\.terminal-notice\.success::before/);
  assert.match(source, /\.terminal-notice\.success code[\s\S]*text-overflow: ellipsis/);
});

test("terminal pane source opens Send prompt for large direct paste", () => {
  const source = readFileSync(fileURLToPath(new URL("../src/components/TerminalPane.tsx", import.meta.url)), "utf8");
  assert.match(source, /LARGE_DIRECT_PASTE_BYTES = 8 \* 1024/);
  assert.match(source, /addEventListener\("paste"/);
  assert.match(source, /openPromptModal\(pasted\)/);
  assert.match(source, /Estimated tokens/);
  assert.match(source, /Save to project and send reference/);
});

test("prompt token estimation handles empty, prose, code-heavy, unicode, and large text", () => {
  assert.equal(promptMetrics("").estimatedTokens, 0);
  assert.equal(promptMetrics("This is a short prompt.").estimatedTokens, 6);
  assert.ok(promptMetrics("function test() {\n  return a === b && c !== d;\n}").estimatedTokens >= 14);
  assert.ok(promptMetrics("café résumé 日本語").estimatedTokens >= 5);
  assert.ok(promptMetrics("a".repeat(40_000)).estimatedTokens >= 10_000);
});

test("prompt risk evaluation follows token and context thresholds", () => {
  const thresholds = DEFAULT_PROMPT_THRESHOLDS;
  assert.equal(evaluatePromptRisk(promptMetrics("small"), thresholds, DEFAULT_CODEX_CONTEXT_STATUS).confirmationRequired, false);

  const advisory = evaluatePromptRisk(promptMetrics("a".repeat(32_000)), thresholds, DEFAULT_CODEX_CONTEXT_STATUS);
  assert.ok(advisory.warnings.some((warning) => warning.severity === "advisory"));

  const strong = evaluatePromptRisk(promptMetrics("a".repeat(64_000)), thresholds, DEFAULT_CODEX_CONTEXT_STATUS);
  assert.ok(strong.warnings.some((warning) => warning.severity === "warning"));

  const confirmation = evaluatePromptRisk(promptMetrics("a".repeat(128_000)), thresholds, DEFAULT_CODEX_CONTEXT_STATUS);
  assert.equal(confirmation.confirmationRequired, true);
  assert.ok(confirmation.warnings.some((warning) => warning.severity === "critical"));

  const contextRisk = evaluatePromptRisk(promptMetrics("a".repeat(10_000)), thresholds, {
    state: "available",
    message: "Context available",
    remainingTokens: 2_000,
    contextWindowTokens: 128_000
  });
  assert.ok(contextRisk.warnings.some((warning) => warning.message.includes("remaining Codex context")));
});

test("prompt threshold normalization falls back safely for invalid values", () => {
  const normalized = normalizePromptThresholds({
    advisoryTokenThreshold: -1,
    strongWarningTokenThreshold: 1,
    confirmationRequiredTokenThreshold: 1,
    contextRiskWarningPercent: 101,
    contextRiskCriticalPercent: 1,
    requireConfirmation: true,
    defaultSpecificationDirectory: "../outside",
    preferredSpecificationExtension: "bad extension"
  });

  assert.equal(normalized.advisoryTokenThreshold, DEFAULT_PROMPT_THRESHOLDS.advisoryTokenThreshold);
  assert.equal(normalized.strongWarningTokenThreshold, normalized.advisoryTokenThreshold);
  assert.equal(normalized.confirmationRequiredTokenThreshold, normalized.strongWarningTokenThreshold);
  assert.equal(normalized.contextRiskWarningPercent, DEFAULT_PROMPT_THRESHOLDS.contextRiskWarningPercent);
  assert.equal(normalized.contextRiskCriticalPercent, normalized.contextRiskWarningPercent);
  assert.equal(normalized.defaultSpecificationDirectory, DEFAULT_PROMPT_THRESHOLDS.defaultSpecificationDirectory);
  assert.equal(normalized.preferredSpecificationExtension, DEFAULT_PROMPT_THRESHOLDS.preferredSpecificationExtension);
});

test("reference prompt helpers keep paths project-relative and filenames safe", () => {
  const filename = defaultSpecificationFilename(new Date("2026-07-14T12:34:00.000Z"), "# Build Feature!", "md");
  assert.equal(filename, "2026-07-14-1234-build-feature.md");
  assert.equal(joinProjectRelativePath(".codex/specifications", filename), `.codex/specifications/${filename}`);
  assert.match(buildReferencePrompt(".codex/specifications/task.md"), /Read the complete specification at:\n\n\.codex\/specifications\/task\.md/);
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
