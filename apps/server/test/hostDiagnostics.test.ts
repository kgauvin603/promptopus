import assert from "node:assert/strict";
import test from "node:test";
import type { HostDiagnosticCheck } from "@codex-mux/shared/protocol";
import {
  classifySshDiagnosticError,
  shouldSkipRemoteChecksAfterConnect
} from "../src/diagnostics/hostDiagnostics.js";

const target = {
  host: "203.0.113.10",
  port: 22,
  user: "opc",
  keyId: "ssh-key-2026-01-02"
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
    stderr: "Load key /Users/you/Projects/codex-mux/.local/ssh-keys/ssh-key-2026-01-02.key: bad permissions"
  }, {
    checkName: "ssh-connect",
    target
  });

  assert.equal(failure.category, "key-permission");
  assert.equal(failure.message.includes(".local/ssh-keys/ssh-key-2026-01-02.key"), false);
  assert.equal(failure.message.includes("<managed-ssh-key>"), true);
});
