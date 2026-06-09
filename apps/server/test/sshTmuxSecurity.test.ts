import assert from "node:assert/strict";
import test from "node:test";
import type { HostConfig } from "../src/config/hostRegistry.js";
import {
  buildRemoteTmuxAttachCommand,
  buildRemoteTmuxCodexCommand,
  buildRemoteTmuxKillCommand,
  buildRemoteTmuxResizeCommand,
  buildSshTmuxCodexArgs,
  buildSshTmuxKillSessionArgs,
  buildSshTmuxResizeSessionArgs
} from "../src/sessions/adapters/SshTmuxCodexAdapter.js";
import {
  assertSafeSshAlias,
  isPathAllowed,
  parseCodexCommand,
  sanitizeTmuxName,
  shellQuote
} from "../src/utils/safeNames.js";
import { parseClientMessage } from "../src/ws/terminalSocket.js";

test("remote cwd must stay inside an allowed prefix", () => {
  assert.equal(isPathAllowed("/home/you/projects", ["/home/you/projects"]), true);
  assert.equal(isPathAllowed("/home/you/projects/app", ["/home/you/projects"]), true);
  assert.equal(isPathAllowed("/home/you/projects-old", ["/home/you/projects"]), false);
  assert.equal(isPathAllowed("/home/you/projects/../secrets", ["/home/you/projects"]), false);
  assert.throws(() => isPathAllowed("", ["/home/you/projects"]), /must not be empty/);
  assert.throws(() => isPathAllowed("relative/path", ["/home/you/projects"]), /absolute POSIX path/);
  assert.throws(() => isPathAllowed("~/projects/app", ["/home/you/projects"]), /home-expansion/);
  assert.throws(() => isPathAllowed("/home/you/projects/\napp", ["/home/you/projects"]), /control characters/);
  assert.throws(() => isPathAllowed("/home/you/projects/$(touch-pwned)", ["/home/you/projects"]), /unsupported characters/);
  assert.throws(() => isPathAllowed("/home/you/projects/app;rm", ["/home/you/projects"]), /unsupported characters/);
});

test("ssh aliases are config aliases, not ssh option strings", () => {
  assert.doesNotThrow(() => assertSafeSshAlias("devbox"));
  assert.doesNotThrow(() => assertSafeSshAlias("dev.box-01_"));
  assert.throws(() => assertSafeSshAlias("-oProxyCommand=sh"), /Unsafe ssh alias/);
  assert.throws(() => assertSafeSshAlias("user@example.com"), /Unsafe ssh alias/);
  assert.throws(() => assertSafeSshAlias("devbox;rm"), /Unsafe ssh alias/);
  assert.throws(() => assertSafeSshAlias("dev box"), /Unsafe ssh alias/);
});

test("tmux names are sanitized and length limited", () => {
  const name = sanitizeTmuxName("Codex: Test.Name With Spaces/$(x)");
  assert.equal(name, "codex-test-name-with-spaces-x");
  assert.match(name, /^[a-z0-9_-]+$/);
  assert.equal(sanitizeTmuxName("///"), "codex");
  assert.equal(sanitizeTmuxName("a".repeat(100)).length, 64);
});

test("codex command is parsed as safe argv, not raw shell", () => {
  assert.deepEqual(parseCodexCommand("codex --profile qa -c model=gpt-5"), [
    "codex",
    "--profile",
    "qa",
    "-c",
    "model=gpt-5"
  ]);
  assert.deepEqual(parseCodexCommand("/opt/bin/codex"), ["/opt/bin/codex"]);
  assert.throws(() => parseCodexCommand("npx codex"), /executable must be codex/);
  assert.throws(() => parseCodexCommand("./codex"), /simple name or an absolute path/);
  assert.throws(() => parseCodexCommand("bin/codex"), /simple name or an absolute path/);
  assert.throws(() => parseCodexCommand("codex; rm -rf /"), /Unsafe codexCommand token/);
  assert.throws(() => parseCodexCommand("codex $(touch /tmp/pwned)"), /Unsafe codexCommand token/);
});

test("remote tmux command quotes cwd, tmux name, and codex argv", () => {
  const cwd = "/home/you/projects/app";
  const tmuxName = sanitizeTmuxName("Dev.Box:Name With Spaces");
  const codexArgv = ["codex", "--profile", "qa"].map((part) => shellQuote(part)).join(" ");
  const inner = `cd ${shellQuote(cwd)} && exec ${codexArgv}`;

  assert.equal(
    buildRemoteTmuxCodexCommand(cwd, "Dev.Box:Name With Spaces", "codex --profile qa"),
    `tmux new-session -A -s ${shellQuote(tmuxName)} ${shellQuote(inner)}`
  );
});

test("ssh args use allowlisted alias and preserve host key checking", () => {
  const host: HostConfig = {
    id: "devbox",
    label: "Dev Box",
    sshAlias: "devbox",
    defaultCwd: "/home/you/projects/app",
    allowedCwds: ["/home/you/projects"],
    codexCommand: "codex --profile qa",
    enabled: true,
    adapter: "ssh-tmux-codex"
  };

  const args = buildSshTmuxCodexArgs({
    host,
    cwd: host.defaultCwd,
    tmuxName: "codex-mux-devbox-test",
    sshBatchMode: true,
    mode: "create-or-attach"
  });

  assert.deepEqual(args.slice(0, 9), [
    "-tt",
    "-o",
    "StrictHostKeyChecking=yes",
    "-o",
    "ConnectTimeout=10",
    "-o",
    "ServerAliveInterval=30",
    "-o",
    "ServerAliveCountMax=3"
  ]);
  assert.equal(args.includes("BatchMode=yes"), true);
  assert.equal(args.at(-2), "devbox");
  assert.notEqual(args.includes("StrictHostKeyChecking=no"), true);
  assert.match(args.at(-1) ?? "", /^tmux new-session -A -s /);
});

test("reconnect ssh args attach only to the known tmux session", () => {
  const host: HostConfig = {
    id: "devbox",
    label: "Dev Box",
    sshAlias: "devbox",
    defaultCwd: "/home/you/projects/app",
    allowedCwds: ["/home/you/projects"],
    codexCommand: "codex --profile qa",
    enabled: true,
    adapter: "ssh-tmux-codex"
  };

  const args = buildSshTmuxCodexArgs({
    host,
    cwd: host.defaultCwd,
    tmuxName: "codex-mux-devbox-restored",
    sshBatchMode: true,
    mode: "attach-existing"
  });

  assert.deepEqual(args.slice(0, 9), [
    "-tt",
    "-o",
    "StrictHostKeyChecking=yes",
    "-o",
    "ConnectTimeout=10",
    "-o",
    "ServerAliveInterval=30",
    "-o",
    "ServerAliveCountMax=3"
  ]);
  assert.equal(args.includes("BatchMode=yes"), true);
  assert.equal(args.at(-2), "devbox");
  assert.equal(args.at(-1), buildRemoteTmuxAttachCommand("codex-mux-devbox-restored"));
  assert.match(args.at(-1) ?? "", /^exec tmux attach-session -t /);
  assert.doesNotMatch(args.at(-1) ?? "", /--profile|&& exec|new-session/);
});

test("terminate ssh args kill only the known tmux session", () => {
  const host: HostConfig = {
    id: "devbox",
    label: "Dev Box",
    sshAlias: "devbox",
    defaultCwd: "/home/you/projects/app",
    allowedCwds: ["/home/you/projects"],
    codexCommand: "codex --profile qa",
    enabled: true,
    adapter: "ssh-tmux-codex"
  };

  const args = buildSshTmuxKillSessionArgs({
    host,
    tmuxName: "codex-mux-devbox-restored",
    sshBatchMode: true
  });

  assert.deepEqual(args.slice(0, 9), [
    "-T",
    "-o",
    "StrictHostKeyChecking=yes",
    "-o",
    "ConnectTimeout=10",
    "-o",
    "ServerAliveInterval=30",
    "-o",
    "ServerAliveCountMax=3"
  ]);
  assert.equal(args.includes("BatchMode=yes"), true);
  assert.equal(args.at(-2), "devbox");
  assert.equal(args.at(-1), buildRemoteTmuxKillCommand("codex-mux-devbox-restored"));
  assert.match(args.at(-1) ?? "", /^exec tmux kill-session -t /);
  assert.doesNotMatch(args.at(-1) ?? "", /--profile|&& exec|new-session/);
});

test("resize ssh args resize only the known tmux session", () => {
  const host: HostConfig = {
    id: "devbox",
    label: "Dev Box",
    sshAlias: "devbox",
    defaultCwd: "/home/you/projects/app",
    allowedCwds: ["/home/you/projects"],
    codexCommand: "codex --profile qa",
    enabled: true,
    adapter: "ssh-tmux-codex"
  };

  const args = buildSshTmuxResizeSessionArgs({
    host,
    tmuxName: "codex-mux-devbox-restored",
    sshBatchMode: true,
    cols: 120,
    rows: 32
  });

  assert.deepEqual(args.slice(0, 9), [
    "-T",
    "-o",
    "StrictHostKeyChecking=yes",
    "-o",
    "ConnectTimeout=10",
    "-o",
    "ServerAliveInterval=30",
    "-o",
    "ServerAliveCountMax=3"
  ]);
  assert.equal(args.includes("BatchMode=yes"), true);
  assert.equal(args.at(-2), "devbox");
  assert.equal(args.at(-1), buildRemoteTmuxResizeCommand("codex-mux-devbox-restored", 120, 32));
  assert.match(args.at(-1) ?? "", /^exec tmux resize-window -t /);
  assert.doesNotMatch(args.at(-1) ?? "", /--profile|&& exec|new-session|kill-session/);
  assert.throws(() => buildRemoteTmuxResizeCommand("codex-mux-devbox-restored", 0, 32), /cols/);
});

test("terminal input messages are byte limited", () => {
  assert.deepEqual(
    parseClientMessage(JSON.stringify({ type: "input", sessionId: "session-1", data: "ok" }), { maxInputBytes: 2 }),
    { type: "input", sessionId: "session-1", data: "ok" }
  );
  assert.throws(
    () => parseClientMessage(JSON.stringify({ type: "input", sessionId: "session-1", data: "nope" }), { maxInputBytes: 2 }),
    /input data exceeds 2 bytes/
  );
});
