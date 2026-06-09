import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import DatabaseConstructor from "better-sqlite3";
import type { SessionSummary } from "@codex-mux/shared/protocol";
import { AuditLog } from "../src/db/auditLog.js";
import { SessionStore } from "../src/db/sessionStore.js";
import { HostRegistry } from "../src/config/hostRegistry.js";
import { SessionManager, type TerminalProcessFactoryInput } from "../src/sessions/SessionManager.js";
import type { TerminalExit, TerminalProcess } from "../src/sessions/TerminalProcess.js";

test("session metadata and audit events persist in the local SQLite store", async () => {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "codex-mux-persistence-test-"));

  try {
    const store = new SessionStore("./.local/state/codex-mux.sqlite", repoRoot);
    const summary: SessionSummary = {
      id: "session-1",
      name: "Recovered Dev",
      hostId: "devbox",
      hostLabel: "Dev Box",
      cwd: "/home/you/projects/app",
      tmuxName: "codex-mux-devbox-session-1",
      adapter: "ssh-tmux-codex",
      status: "detached",
      createdAt: "2026-06-07T10:00:00.000Z",
      updatedAt: "2026-06-07T10:01:00.000Z"
    };

    store.upsertSession(summary);
    store.writeAuditEvent({
      timestamp: "2026-06-07T10:02:00.000Z",
      type: "session.created",
      actor: "local-owner",
      sessionId: summary.id,
      hostId: summary.hostId,
      cwd: summary.cwd,
      adapter: summary.adapter,
      result: "success",
      metadata: { tmuxName: summary.tmuxName }
    });
    store.close();

    const reopened = new SessionStore("./.local/state/codex-mux.sqlite", repoRoot);
    const stale = reopened.listStaleSessions();
    reopened.close();

    const db = new DatabaseConstructor(path.join(repoRoot, ".local", "state", "codex-mux.sqlite"), { readonly: true });
    const auditCount = db.prepare<[string, string], { count: number }>(
      "SELECT COUNT(*) AS count FROM audit_events WHERE session_id = ? AND type = ?"
    ).get(summary.id, "session.created")?.count;
    db.close();

    assert.equal(stale.length, 1);
    assert.equal(auditCount, 1);
    assert.deepEqual(stale[0], {
      id: "session-1",
      name: "Recovered Dev",
      hostId: "devbox",
      cwd: "/home/you/projects/app",
      tmuxName: "codex-mux-devbox-session-1",
      adapter: "ssh-tmux-codex",
      status: "detached",
      createdAt: "2026-06-07T10:00:00.000Z",
      updatedAt: "2026-06-07T10:01:00.000Z",
      exitCode: null,
      exitSignal: null,
      errorMessage: null
    });
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("restored sessions reattach only after host and cwd allowlist validation", async () => {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "codex-mux-restore-test-"));
  const hostsFile = "hosts.local.json";
  const captured: TerminalProcessFactoryInput[] = [];

  try {
    await writeFile(path.join(repoRoot, hostsFile), JSON.stringify({
      hosts: [
        {
          id: "devbox",
          label: "Dev Box",
          sshAlias: "devbox",
          defaultCwd: "/home/you/projects/app",
          allowedCwds: ["/home/you/projects"],
          codexCommand: "codex",
          enabled: true,
          adapter: "ssh-tmux-codex"
        }
      ]
    }));

    const store = new SessionStore("./.local/state/codex-mux.sqlite", repoRoot);
    store.upsertSession({
      id: "session-1",
      name: "Recovered Dev",
      hostId: "devbox",
      hostLabel: "Dev Box",
      cwd: "/home/you/projects/app",
      tmuxName: "codex-mux-devbox-session-1",
      adapter: "ssh-tmux-codex",
      status: "connected",
      createdAt: "2026-06-07T10:00:00.000Z",
      updatedAt: "2026-06-07T10:01:00.000Z"
    });

    const auditLog = new AuditLog("./.local/audit/audit.jsonl", repoRoot, store);
    const manager = new SessionManager({
      hostRegistry: HostRegistry.load(hostsFile, repoRoot),
      auditLog,
      sessionStore: store,
      sshBatchMode: true,
      maxSessions: 8,
      maxSessionsPerHost: 4,
      idleTimeoutMs: 0,
      processFactory: (input) => {
        captured.push(input);
        return new FakeTerminalProcess();
      }
    });

    assert.equal(manager.list().length, 1);
    assert.equal(manager.list()[0]?.status, "stale");
    manager.detachSender(() => undefined);
    assert.equal(manager.list()[0]?.status, "stale");

    const attached = manager.attach("session-1", () => undefined, { cols: 120, rows: 32 });
    assert.equal(attached.status, "connected");
    assert.equal(attached.errorMessage, undefined);
    assert.equal(captured.length, 1);
    assert.equal(captured[0]?.host.id, "devbox");
    assert.equal(captured[0]?.cwd, "/home/you/projects/app");
    assert.equal(captured[0]?.tmuxName, "codex-mux-devbox-session-1");
    assert.equal(captured[0]?.mode, "attach-existing");
    store.close();
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("manager close disposes local ssh processes without marking remote tmux sessions exited", async () => {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "codex-mux-close-test-"));
  const hostsFile = "hosts.local.json";
  let process: FakeTerminalProcess | undefined;

  try {
    await writeFile(path.join(repoRoot, hostsFile), JSON.stringify({
      hosts: [
        {
          id: "devbox",
          label: "Dev Box",
          sshAlias: "devbox",
          defaultCwd: "/home/you/projects/app",
          allowedCwds: ["/home/you/projects"],
          codexCommand: "codex",
          enabled: true,
          adapter: "ssh-tmux-codex"
        }
      ]
    }));

    const store = new SessionStore("./.local/state/codex-mux.sqlite", repoRoot);
    const auditLog = new AuditLog("./.local/audit/audit.jsonl", repoRoot, store);
    const manager = new SessionManager({
      hostRegistry: HostRegistry.load(hostsFile, repoRoot),
      auditLog,
      sessionStore: store,
      sshBatchMode: true,
      maxSessions: 8,
      maxSessionsPerHost: 4,
      idleTimeoutMs: 0,
      processFactory: () => {
        process = new FakeTerminalProcess();
        return process;
      }
    });

    const session = manager.create({
      hostId: "devbox",
      cwd: "/home/you/projects/app",
      name: "Active Remote",
      size: { cols: 120, rows: 32 },
      actor: "test"
    }, () => undefined);

    assert.ok(process);
    manager.close();
    assert.equal(process.disposed, true);
    assert.equal(process.killed, false);
    assert.equal(manager.list()[0]?.status, "detached");

    const stale = store.listStaleSessions();
    assert.equal(stale.length, 1);
    assert.equal(stale[0]?.id, session.id);
    assert.equal(stale[0]?.status, "detached");
    store.close();
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

class FakeTerminalProcess implements TerminalProcess {
  disposed = false;
  killed = false;

  write(_data: string): void {}
  resize(_cols: number, _rows: number): void {}
  dispose(): void {
    this.disposed = true;
  }
  kill(): void {
    this.killed = true;
  }
  onData(_callback: (data: string) => void): void {}
  onExit(_callback: (exit: TerminalExit) => void): void {}
}
