import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { HostConfig } from "../src/config/hostRegistry.js";
import { resolveCodexCommand, resolveLocalExecutable } from "../src/config/localCommands.js";
import {
  buildRemoteTmuxAttachCommand,
  buildRemoteAppServerStartCommand,
  buildRemoteTmuxCodexCommand,
  buildRemoteTmuxSendKeysCommand,
  buildRemoteTmuxKillCommand,
  buildSshTmuxCodexArgs,
  buildSshTmuxSendKeysArgs,
  buildSshTmuxKillSessionArgs,
  remoteTelemetryPort,
  resolveSshExecutable,
  sshDisplayTarget
} from "../src/sessions/adapters/SshTmuxCodexAdapter.js";
import {
  buildLocalTmuxCodexArgs,
  buildLocalTmuxSendKeysArgs
} from "../src/sessions/adapters/LocalTmuxCodexAdapter.js";
import { applyCodexTuiLaunchOverrides } from "../src/sessions/codexTuiConfig.js";
import {
  assertSafeHostAddress,
  assertSafeSlug,
  assertSafeSshAlias,
  assertSafeUnixUser,
  isLocalPathAllowed,
  isPathAllowed,
  normalizeLocalPath,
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

test("local cwd must stay inside an allowed local project prefix", () => {
  assert.equal(isLocalPathAllowed("/Users/you/Projects/app", ["/Users/you/Projects"]), true);
  assert.equal(isLocalPathAllowed("/Users/you/Projects/app/src", ["/Users/you/Projects"]), true);
  assert.equal(isLocalPathAllowed("/Users/you/Projects-old", ["/Users/you/Projects"]), false);
  assert.equal(normalizeLocalPath("/Users/you/Projects/app/.."), "/Users/you/Projects");
  assert.throws(() => normalizeLocalPath("/"), /filesystem root/);
  assert.throws(() => normalizeLocalPath("relative/path"), /absolute path/);
  assert.throws(() => normalizeLocalPath("~/Projects/app"), /home-expansion/);
  assert.throws(() => normalizeLocalPath("/Users/you/Projects/\napp"), /control characters/);
  assert.throws(() => normalizeLocalPath("/Users/you/Projects/$(touch-pwned)"), /unsupported characters/);
  assert.throws(() => normalizeLocalPath("/Users/you/Projects/app;rm"), /unsupported characters/);
});

test("host, key id, and username validators reject shell-shaped input", () => {
  assert.doesNotThrow(() => assertSafeSlug("oci-key-2026-01-02", "SSH key id"));
  assert.doesNotThrow(() => assertSafeSlug("my-remote-key", "SSH key id"));
  assert.doesNotThrow(() => assertSafeHostAddress("203.0.113.10"));
  assert.doesNotThrow(() => assertSafeHostAddress("codex-host.example.internal"));
  assert.doesNotThrow(() => assertSafeUnixUser("opc"));

  assert.throws(() => assertSafeSlug("-oProxyCommand", "SSH key id"), /Unsafe SSH key id/);
  assert.throws(() => assertSafeHostAddress("http://203.0.113.10"), /hostname or IP|unsafe/i);
  assert.throws(() => assertSafeHostAddress("203.0.113.10;rm"), /unsafe/i);
  assert.throws(() => assertSafeHostAddress("host $(touch pwned)"), /unsafe/i);
  assert.throws(() => assertSafeUnixUser("opc;rm"), /Unsafe SSH username/);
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
  const codexArgv = ["codex", "--profile", "qa", "-c", "tui.animations=false", "-c", "tui.pet=\"disabled\""].map((part) => shellQuote(part)).join(" ");
  const inner = `cd ${shellQuote(cwd)} && exec ${codexArgv}`;

  assert.equal(
    buildRemoteTmuxCodexCommand(cwd, "Dev.Box:Name With Spaces", "codex --profile qa"),
    `tmux new-session -A -s ${shellQuote(tmuxName)} ${shellQuote(inner)}`
  );
});

test("remote tmux command appends validated resume arg when provided", () => {
  const command = buildRemoteTmuxCodexCommand(
    "/home/you/projects/app",
    "codex-mux-devbox-test",
    "codex --profile qa",
    "test-session-123"
  );

  assert.match(command, /^tmux new-session -A -s /);
  assert.equal(command.includes("codex"), true);
  assert.equal(command.includes("--profile"), true);
  assert.equal(command.includes("qa"), true);
  assert.equal(command.includes("tui.animations=false"), true);
  assert.equal(command.includes('tui.pet="disabled"'), true);
  assert.equal(command.includes("resume"), true);
  assert.equal(command.includes("test-session-123"), true);
  assert.throws(
    () => buildRemoteTmuxCodexCommand("/home/you/projects/app", "codex-mux-devbox-test", "codex", "abc;rm"),
    /Unsafe Codex resume arg/
  );
});

test("remote tmux command uses codex resume --last for last-in-cwd strategy", () => {
  const command = buildRemoteTmuxCodexCommand(
    "/home/you/projects/app",
    "codex-mux-devbox-test",
    "codex --profile qa",
    { strategy: "last-in-cwd" }
  );

  assert.match(command, /^tmux new-session -A -s /);
  assert.equal(command.includes("tui.animations=false"), true);
  assert.equal(command.includes('tui.pet="disabled"'), true);
  assert.equal(command.includes("resume"), true);
  assert.equal(command.includes("--last"), true);
  assert.equal(command.includes("test-session-123"), false);
});

test("local tmux command constructs fresh and resume launches without SSH", () => {
  const fresh = buildLocalTmuxCodexArgs({
    cwd: "/Users/you/Projects/app",
    tmuxName: "codex-mux-local-app",
    codexCommand: "codex --profile qa",
    mode: "create-or-attach"
  });
  assert.deepEqual(fresh.slice(0, 4), ["new-session", "-A", "-s", "codex-mux-local-app"]);
  assert.match(fresh.at(-1) ?? "", /^cd /);
  assert.match(fresh.at(-1) ?? "", /&& exec '.+codex' '--profile' 'qa' '-c' 'tui\.animations=false' '-c' 'tui\.pet="disabled"'$/);
  assert.equal(fresh.join(" ").includes("ssh"), false);
  assert.equal(fresh.join(" ").includes("--remote"), false, "local TUI must not be forced onto a separate App Server thread");

  const last = buildLocalTmuxCodexArgs({
    cwd: "/Users/you/Projects/app",
    tmuxName: "codex-mux-local-app",
    codexCommand: "codex",
    mode: "create-or-attach",
    resume: { strategy: "last-in-cwd" },
    remoteEndpoint: "ws://127.0.0.1:43101"
  });
  assert.match(last.at(-1) ?? "", /'.+codex' '-c' 'tui\.animations=false' '-c' 'tui\.pet="disabled"' '--remote' 'ws:\/\/127\.0\.0\.1:43101' 'resume' '--last'$/);

  const sessionId = buildLocalTmuxCodexArgs({
    cwd: "/Users/you/Projects/app",
    tmuxName: "codex-mux-local-app",
    codexCommand: "codex",
    mode: "create-or-attach",
    resume: { strategy: "session-id", resumeArg: "test-session-123" },
    remoteEndpoint: "ws://127.0.0.1:43102"
  });
  assert.match(sessionId.at(-1) ?? "", /'.+codex' '-c' 'tui\.animations=false' '-c' 'tui\.pet="disabled"' '--remote' 'ws:\/\/127\.0\.0\.1:43102' 'resume' 'test-session-123'$/);
  assert.throws(
    () => buildLocalTmuxCodexArgs({
      cwd: "/Users/you/Projects/app",
      tmuxName: "codex-mux-local-app",
      codexCommand: "codex",
      mode: "create-or-attach",
      resume: { strategy: "session-id", resumeArg: "abc;rm" }
    }),
    /Unsafe Codex resume arg/
  );
});

test("Codex TUI launch overrides disable animations and pet by default with explicit opt-back", () => {
  assert.deepEqual(
    applyCodexTuiLaunchOverrides(["codex"]),
    ["codex", "-c", "tui.animations=false", "-c", "tui.pet=\"disabled\""]
  );
  assert.deepEqual(
    applyCodexTuiLaunchOverrides(["codex"], { animations: "inherit", pet: "inherit" }),
    ["codex"]
  );
  assert.deepEqual(
    applyCodexTuiLaunchOverrides(["codex"], { animations: "true", pet: "classic-pet" }),
    ["codex", "-c", "tui.animations=true", "-c", "tui.pet=\"classic-pet\""]
  );
  assert.throws(
    () => applyCodexTuiLaunchOverrides(["codex"], { animations: "false", pet: "bad pet" }),
    /CODEX_MUX_CODEX_TUI_PET/
  );
});

test("local command resolution finds codex and tmux through safe extra PATH", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "codex-mux-local-path-test-"));
  try {
    const codex = path.join(dir, "codex");
    const tmux = path.join(dir, "tmux");
    writeFileSync(codex, "#!/bin/sh\nexit 0\n");
    writeFileSync(tmux, "#!/bin/sh\nexit 0\n");
    chmodSync(codex, 0o700);
    chmodSync(tmux, 0o700);

    assert.equal(resolveLocalExecutable("tmux", dir), tmux);
    assert.equal(resolveCodexCommand("codex --profile qa", dir)?.executable, codex);
    assert.equal(resolveCodexCommand("codex --profile qa", dir)?.args.join(" "), "--profile qa");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("local save and close control path sends tmux send-keys with clear-line quit", () => {
  assert.deepEqual(
    buildLocalTmuxSendKeysArgs("codex-mux-local-app", "/quit"),
    ["send-keys", "-t", "codex-mux-local-app", "C-u", "/quit", "Enter"]
  );
  assert.throws(() => buildLocalTmuxSendKeysArgs("codex-mux-local-app", "quit" as "/quit"), /Unsupported Codex exit command/);
});

test("save and close control path sends tmux send-keys with clear-line quit", () => {
  const host: HostConfig = {
    id: "devbox",
    label: "Dev Box",
    sshAlias: "devbox",
    defaultCwd: "/home/you/projects/app",
    allowedCwds: ["/home/you/projects"],
    codexCommand: "codex",
    enabled: true,
    adapter: "ssh-tmux-codex"
  };

  const remote = buildRemoteTmuxSendKeysCommand("codex-mux-devbox-test", "/quit");
  assert.equal(remote, `exec tmux send-keys -t ${shellQuote("codex-mux-devbox-test")} C-u ${shellQuote("/quit")} Enter`);

  const args = buildSshTmuxSendKeysArgs({
    host,
    tmuxName: "codex-mux-devbox-test",
    sshBatchMode: true,
    command: "/quit"
  });
  assert.equal(args.at(-2), "devbox");
  assert.equal(args.at(-1), remote);
  assert.throws(() => buildRemoteTmuxSendKeysCommand("codex-mux-devbox-test", "quit" as "/quit"), /Unsupported Codex exit command/);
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
    mode: "create-or-attach",
    resumeArg: "resume-123"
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
  assert.equal((args.at(-1) ?? "").includes("resume-123"), true);
});

test("SSH telemetry uses a loopback-only reverse forward and launches Codex with --remote", () => {
  const host: HostConfig = {
    id: "devbox",
    label: "Dev Box",
    sshAlias: "devbox",
    defaultCwd: "/home/you/projects/app",
    allowedCwds: ["/home/you/projects"],
    codexCommand: "codex",
    enabled: true,
    adapter: "ssh-tmux-codex"
  };
  const remotePort = remoteTelemetryPort("test-session-123");
  assert.equal(remoteTelemetryPort("test-session-123"), remotePort);
  assert.ok(remotePort >= 42_000 && remotePort < 52_000);
  const args = buildSshTmuxCodexArgs({
    host,
    cwd: host.defaultCwd,
    tmuxName: "codex-mux-devbox-test",
    sshBatchMode: true,
    mode: "create-or-attach",
    remoteTelemetry: { remotePort, localProxyPort: 43101, localForwardPort: 43102, remoteAppServerPort: remotePort + 10_000 }
  });
  assert.equal(args.includes("ExitOnForwardFailure=yes"), true);
  assert.equal(args.includes(`127.0.0.1:${remotePort}:127.0.0.1:43101`), true);
  assert.equal(args.includes(`127.0.0.1:43102:127.0.0.1:${remotePort + 10_000}`), true);
  assert.equal((args.at(-1) ?? "").includes(`app-server`), true);
  assert.equal((args.at(-1) ?? "").includes("--remote"), true);
  assert.equal((args.at(-1) ?? "").includes(`ws://127.0.0.1:${remotePort}`), true);
});

test("direct SSH telemetry launches TUI against the remote loopback App Server", () => {
  const host: HostConfig = {
    id: "devbox", label: "Dev Box", sshAlias: "devbox", defaultCwd: "/home/you/projects/app",
    allowedCwds: ["/home/you/projects"], codexCommand: "codex", enabled: true, adapter: "ssh-tmux-codex"
  };
  const args = buildSshTmuxCodexArgs({ host, cwd: host.defaultCwd, tmuxName: "codex-mux-direct", sshBatchMode: true, mode: "create-or-attach", remoteTelemetry: { localForwardPort: 43001, remoteAppServerPort: 53001, direct: true } });
  assert.equal(args.includes("-R"), false);
  assert.equal(args.includes("-L"), false);
  assert.match(args.at(-1) ?? "", /--remote.*ws:\/\/127\.0\.0\.1:53001/);
  const server = buildRemoteAppServerStartCommand("codex", "codex-mux-direct", 53001);
  assert.match(server, /app-server --listen/);
  assert.match(server, /127\.0\.0\.1:53001/);
  assert.doesNotMatch(server, /0\.0\.0\.0/);
});

test("structured ssh args use server-resolved identity key argv", () => {
  const host: HostConfig = {
    id: "oci-codex",
    label: "OCI Codex",
    ssh: {
      host: "203.0.113.10",
      port: 22,
      user: "opc",
      identityKeyId: "oci-key-2026-01-02",
      resolvedIdentityKeyPath: "/repo/.local/ssh-keys/oci-key-2026-01-02.key"
    },
    defaultCwd: "/home/opc",
    allowedCwds: ["/home/opc", "/home/opc/projects"],
    codexCommand: "codex",
    enabled: true,
    adapter: "ssh-tmux-codex"
  };

  const args = buildSshTmuxCodexArgs({
    host,
    cwd: host.defaultCwd,
    tmuxName: "codex-mux-oci-test",
    sshBatchMode: true,
    mode: "create-or-attach"
  });

  assert.equal(args.includes("StrictHostKeyChecking=no"), false);
  assert.equal(args.includes("IdentitiesOnly=yes"), true);
  assert.equal(args.includes("/repo/.local/ssh-keys/oci-key-2026-01-02.key"), true);
  assert.equal(args.includes("opc@203.0.113.10"), true);
  assert.equal(args.includes("opc@203.0.113.10:22"), false);
  assert.equal(args.includes("-p"), true);
  assert.equal(args[args.indexOf("-p") + 1], "22");
  assert.match(args.at(-1) ?? "", /^tmux new-session -A -s /);
});

test("structured ssh args include port through -p and never user@host:port", () => {
  const host: HostConfig = {
    id: "oci-codex",
    label: "OCI Codex",
    ssh: {
      host: "203.0.113.10",
      port: 2222,
      user: "opc",
      identityKeyId: "oci-key-2026-01-02",
      resolvedIdentityKeyPath: "/repo/.local/ssh-keys/oci-key-2026-01-02.key"
    },
    defaultCwd: "/home/opc",
    allowedCwds: ["/home/opc"],
    codexCommand: "codex",
    enabled: true,
    adapter: "ssh-tmux-codex"
  };

  const args = buildSshTmuxCodexArgs({
    host,
    cwd: host.defaultCwd,
    tmuxName: "codex-mux-oci-test",
    sshBatchMode: true,
    mode: "create-or-attach"
  });

  assert.equal(args.includes("-p"), true);
  assert.equal(args[args.indexOf("-p") + 1], "2222");
  assert.equal(args.includes("opc@203.0.113.10"), true);
  assert.equal(args.includes("opc@203.0.113.10:2222"), false);
  assert.equal(sshDisplayTarget(host), "opc@203.0.113.10 -p 2222");
});

test("ssh executable resolver chooses an ssh executable path", () => {
  assert.match(resolveSshExecutable(), /(^|\/)ssh$/);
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

test("ssh adapter production source does not include tmux resize command injection", () => {
  const source = readFileSync(new URL("../src/sessions/adapters/SshTmuxCodexAdapter.ts", import.meta.url), "utf8");
  assert.equal(source.includes(["resize", "window"].join("-")), false);
  assert.equal(source.includes(["resize", "pane"].join("-")), false);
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

test("create session messages strip raw SSH details at the protocol boundary", () => {
  const message = parseClientMessage(JSON.stringify({
    type: "createSession",
    requestId: "create-1",
    hostId: "oci-codex-1",
    cwd: "/home/opc",
    name: "safe",
    size: { cols: 120, rows: 32 },
    host: "203.0.113.10",
    user: "opc",
    keyPath: "/tmp/id_rsa",
    sshOptions: ["-o", "ProxyCommand=sh"],
    command: "ssh -i /tmp/id_rsa opc@203.0.113.10",
    resumeCommand: "codex resume $(touch pwned)",
    resumeArg: "$(touch pwned)"
  }), { maxInputBytes: 16_384 });

  assert.deepEqual(message, {
    type: "createSession",
    requestId: "create-1",
    hostId: "oci-codex-1",
    cwd: "/home/opc",
    name: "safe",
    size: { cols: 120, rows: 32 }
  });
});
