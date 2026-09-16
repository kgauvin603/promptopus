import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { HostDiagnosticCheck } from "@promptopus/shared/protocol";
import { HostRegistry } from "../src/config/hostRegistry.js";
import { resolveTmuxExecutable } from "../src/config/localCommands.js";
import {
  classifySshDiagnosticError,
  runHostDiagnostics,
  shouldSkipRemoteChecksAfterConnect
} from "../src/diagnostics/hostDiagnostics.js";

const target = {
  host: "203.0.113.10",
  port: 22,
  user: "opc",
  keyId: "my-remote-key"
};

test("SSH network timeout is classified with OCI remediation and skips remote checks", () => {
  const failure = classifySshDiagnosticError({
    killed: true,
    signal: "SIGTERM",
    stderr: "ssh: connect to host 203.0.113.10 port 22: Operation timed out"
  }, {
    checkName: "ssh-connect",
    target
  });

  assert.equal(failure.category, "network-timeout");
  assert.equal(
    failure.message,
    "The Mac cannot reach 203.0.113.10:22. Check OCI public IP, security list or NSG ingress rule, route table, internet gateway, instance state, and local network/VPN."
  );

  const connectCheck: HostDiagnosticCheck = {
    name: "ssh-connect",
    ok: false,
    status: "fail",
    category: failure.category,
    message: failure.message,
    remediation: failure.remediation
  };
  assert.equal(shouldSkipRemoteChecksAfterConnect(connectCheck), true);
});

test("SSH classifier identifies host key and auth failures", () => {
  assert.equal(classifySshDiagnosticError({
    code: 255,
    stderr: "Host key verification failed."
  }, {
    checkName: "ssh-connect",
    target
  }).category, "host-key-verification");

  assert.equal(classifySshDiagnosticError({
    code: 255,
    stderr: "opc@203.0.113.10: Permission denied (publickey)."
  }, {
    checkName: "ssh-connect",
    target
  }).category, "auth-failed");
});

test("SSH classifier maps remote dependency failures to specific categories", () => {
  const tmux = classifySshDiagnosticError({ code: 1, stderr: "" }, {
    checkName: "tmux",
    target
  });
  assert.equal(tmux.category, "remote-tmux-missing");
  assert.equal(tmux.message, "SSH connected, but tmux is not installed or not on PATH on the remote host.");

  const codex = classifySshDiagnosticError({ code: 1, stderr: "" }, {
    checkName: "codex",
    target
  });
  assert.equal(codex.category, "remote-codex-missing");
  assert.equal(codex.message, "SSH connected, but Codex CLI is not installed or not on PATH on the remote host.");

  const cwd = classifySshDiagnosticError({ code: 1, stderr: "" }, {
    checkName: "cwd",
    target
  });
  assert.equal(cwd.category, "remote-cwd-missing");
  assert.match(cwd.remediation, /remote Linux path such as \/home\/opc/);
});

test("SSH classifier redacts managed private key paths", () => {
  const failure = classifySshDiagnosticError({
    code: 255,
    stderr: "Load key /Users/you/Projects/promptopus/.local/ssh-keys/my-remote-key.key: bad permissions"
  }, {
    checkName: "ssh-connect",
    target
  });

  assert.equal(failure.category, "key-permission");
  assert.equal(failure.message.includes(".local/ssh-keys/my-remote-key.key"), false);
  assert.equal(failure.message.includes("<managed-ssh-key>"), true);
});

test("local diagnostics detect missing cwd before launching a terminal", async () => {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "codex-mux-local-diag-missing-cwd-"));
  try {
    const missingCwd = path.join(repoRoot, "missing-project");
    await writeFile(path.join(repoRoot, "hosts.local.json"), JSON.stringify({
      hosts: [{
        id: "local-project",
        label: "Local Project",
        adapter: "local-tmux-codex",
        enabled: true,
        defaultCwd: missingCwd,
        allowedCwds: [missingCwd],
        codexCommand: "codex"
      }]
    }));

    const result = await runHostDiagnostics({
      hostRegistry: HostRegistry.load("hosts.local.json", repoRoot),
      hostId: "local-project",
      cwd: missingCwd,
      sshBatchMode: true,
      localPathExtra: ""
    });

    assert.equal(result.ok, false);
    assert.equal(result.checks.some((check) => check.category === "local-cwd-missing"), true);
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("local diagnostics classify missing tmux as local-tmux-missing", async () => {
  if (resolveTmuxExecutable("")) return;
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "codex-mux-local-diag-missing-tmux-"));
  try {
    const cwd = path.join(repoRoot, "project");
    await mkdir(cwd);
    await writeFile(path.join(repoRoot, "hosts.local.json"), JSON.stringify({
      hosts: [{
        id: "local-project",
        label: "Local Project",
        adapter: "local-tmux-codex",
        enabled: true,
        defaultCwd: cwd,
        allowedCwds: [cwd],
        codexCommand: "codex"
      }]
    }));

    const result = await runHostDiagnostics({
      hostRegistry: HostRegistry.load("hosts.local.json", repoRoot),
      hostId: "local-project",
      cwd,
      sshBatchMode: true,
      localPathExtra: ""
    });

    const tmux = result.checks.find((check) => check.name === "tmux");
    assert.equal(tmux?.category, "local-tmux-missing");
    assert.match(tmux?.message ?? "", /brew install tmux/);
    assert.doesNotMatch(tmux?.message ?? "", /remote host/i);
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("local diagnostics detect missing codex through safe local path resolution", async () => {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "codex-mux-local-diag-missing-codex-"));
  try {
    const cwd = path.join(repoRoot, "project");
    await writeFile(path.join(repoRoot, "hosts.local.json"), JSON.stringify({
      hosts: [{
        id: "local-project",
        label: "Local Project",
        adapter: "local-tmux-codex",
        enabled: true,
        defaultCwd: cwd,
        allowedCwds: [cwd],
        codexCommand: "/no/such/codex"
      }]
    }));
    await mkdir(cwd);

    const result = await runHostDiagnostics({
      hostRegistry: HostRegistry.load("hosts.local.json", repoRoot),
      hostId: "local-project",
      cwd,
      sshBatchMode: true,
      localPathExtra: ""
    });

    assert.equal(result.ok, false);
    assert.equal(result.checks.some((check) => check.category === "local-codex-missing"), true);
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});
