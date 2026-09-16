import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import DatabaseConstructor from "better-sqlite3";
import type { SessionSummary, TerminalSize } from "@promptopus/shared/protocol";
import { AuditLog } from "../src/db/auditLog.js";
import { SessionStore } from "../src/db/sessionStore.js";
import { HostRegistry } from "../src/config/hostRegistry.js";
import { resolveTmuxExecutable } from "../src/config/localCommands.js";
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
        },
        {
          id: "localbox",
          label: "Local Box",
          defaultCwd: "/Users/you/Projects/app",
          allowedCwds: ["/Users/you/Projects"],
          codexCommand: "codex",
          enabled: true,
          adapter: "local-tmux-codex"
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
        },
        {
          id: "localbox",
          label: "Local Box",
          defaultCwd: "/Users/you/Projects/app",
          allowedCwds: ["/Users/you/Projects"],
          codexCommand: "codex",
          enabled: true,
          adapter: "local-tmux-codex"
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
    assert.deepEqual(process.writes, []);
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

test("failed sessions can be cleared from memory and persisted state", async () => {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "codex-mux-clear-failed-test-"));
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
        },
        {
          id: "localbox",
          label: "Local Box",
          defaultCwd: "/Users/you/Projects/app",
          allowedCwds: ["/Users/you/Projects"],
          codexCommand: "codex",
          enabled: true,
          adapter: "local-tmux-codex"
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
      name: "Missing tmux",
      size: { cols: 120, rows: 32 },
      actor: "test"
    }, () => undefined);

    process?.fail(127);
    assert.equal(manager.list()[0]?.status, "error");

    assert.deepEqual(manager.clearFailedSessions("test"), [session.id]);
    assert.equal(process?.disposed, false);
    assert.deepEqual(manager.list(), []);
    assert.deepEqual(store.listSessions(), []);
    store.close();
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("resize changes terminal dimensions without writing input and ignores duplicate or invalid sizes", async () => {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "codex-mux-resize-test-"));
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
        },
        {
          id: "localbox",
          label: "Local Box",
          defaultCwd: "/Users/you/Projects/app",
          allowedCwds: ["/Users/you/Projects"],
          codexCommand: "codex",
          enabled: true,
          adapter: "local-tmux-codex"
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
      name: "Resize Test",
      size: { cols: 120, rows: 32 },
      actor: "test"
    }, () => undefined);

    manager.resize(session.id, { cols: 120, rows: 32 });
    manager.resize(session.id, { cols: 0, rows: 0 });
    assert.deepEqual(process?.resizes, []);

    manager.resize(session.id, { cols: 121, rows: 33 });
    manager.resize(session.id, { cols: 121, rows: 33 });
    assert.deepEqual(process?.resizes, [{ cols: 121, rows: 33 }]);
    assert.deepEqual(process?.writes, []);
    assert.equal(process?.writes.some((data) => data.includes(["resize", "window"].join("-"))), false);
    store.close();
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("manager enforces max live sessions and lets errored sessions stop counting", async () => {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "codex-mux-live-limit-test-"));
  const hostsFile = "hosts.local.json";
  const processes: FakeTerminalProcess[] = [];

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
        },
        {
          id: "localbox",
          label: "Local Box",
          defaultCwd: "/Users/you/Projects/app",
          allowedCwds: ["/Users/you/Projects"],
          codexCommand: "codex",
          enabled: true,
          adapter: "local-tmux-codex"
        }
      ]
    }));

    const store = new SessionStore("./.local/state/codex-mux.sqlite", repoRoot);
    const manager = new SessionManager({
      hostRegistry: HostRegistry.load(hostsFile, repoRoot),
      auditLog: { write() { /* test no-op */ } } as never,
      sessionStore: store,
      sshBatchMode: true,
      maxSessions: 8,
      maxLiveSessions: 6,
      maxSessionsPerHost: 8,
      idleTimeoutMs: 0,
      processFactory: () => {
        const process = new FakeTerminalProcess();
        processes.push(process);
        return process;
      }
    });

    const create = (name: string, hostId = "devbox", cwd = "/home/you/projects/app") => manager.create({
      hostId,
      cwd,
      name,
      size: { cols: 120, rows: 32 },
      actor: "test"
    }, () => undefined);

    create("one");
    create("two");
    create("three", "localbox", "/Users/you/Projects/app");
    create("four", "localbox", "/Users/you/Projects/app");
    create("five", "localbox", "/Users/you/Projects/app");
    create("six", "localbox", "/Users/you/Projects/app");

    assert.throws(() => create("seven"), /Maximum 6 live terminal sessions reached/);

    processes[0]?.fail(1);
    const replacement = create("replacement");
    assert.equal(replacement.name, "replacement");
    store.close();
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("resume memory starts named sessions with resume unless fresh is requested", async () => {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "codex-mux-resume-start-test-"));
  const hostsFile = "hosts.local.json";
  const captured: TerminalProcessFactoryInput[] = [];

  try {
    await writeFile(path.join(repoRoot, hostsFile), JSON.stringify({
      hosts: [{
        id: "devbox",
        label: "Dev Box",
        sshAlias: "devbox",
        defaultCwd: "/home/you/projects/app",
        allowedCwds: ["/home/you/projects"],
        codexCommand: "codex",
        enabled: true,
        adapter: "ssh-tmux-codex"
      }]
    }));

    const store = new SessionStore("./.local/state/codex-mux.sqlite", repoRoot);
    store.upsertResumeMemory({
      id: "memory-1",
      hostId: "devbox",
      cwd: "/home/you/projects/app",
      sessionName: "Test-1",
      strategy: "session-id",
      resumeArg: "test-session-123",
      resumeArgPreview: "test-session-123",
      displayResumeCommand: "codex resume test-session-123",
      capturedAt: "2026-06-18T00:00:00.000Z",
      status: "available",
      createdAt: "2026-06-18T00:00:00.000Z",
      updatedAt: "2026-06-18T00:00:00.000Z"
    });
    store.upsertResumeMemory({
      id: "memory-2",
      hostId: "devbox",
      cwd: "/home/you/projects/app",
      sessionName: "Test-Last",
      strategy: "last-in-cwd",
      displayResumeCommand: "codex resume --last",
      savedAt: "2026-06-18T00:01:00.000Z",
      status: "available",
      createdAt: "2026-06-18T00:01:00.000Z",
      updatedAt: "2026-06-18T00:01:00.000Z"
    });
    const manager = new SessionManager({
      hostRegistry: HostRegistry.load(hostsFile, repoRoot),
      auditLog: { write() { /* test no-op */ } } as never,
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

    manager.create({
      hostId: "devbox",
      cwd: "/home/you/projects/app",
      name: "Test-1",
      size: { cols: 120, rows: 32 },
      actor: "test",
      resumeMode: "auto"
    }, () => undefined);

    manager.create({
      hostId: "devbox",
      cwd: "/home/you/projects/app",
      name: "Test-1",
      size: { cols: 120, rows: 32 },
      actor: "test",
      resumeMode: "fresh"
    }, () => undefined);

    manager.create({
      hostId: "devbox",
      cwd: "/home/you/projects/app",
      name: "Test-Last",
      size: { cols: 120, rows: 32 },
      actor: "test",
      resumeMode: "auto"
    }, () => undefined);

    assert.equal(captured[0]?.resumeStrategy, "session-id");
    assert.equal(captured[0]?.resumeArg, "test-session-123");
    assert.equal(captured[1]?.resumeStrategy, undefined);
    assert.equal(captured[1]?.resumeArg, undefined);
    assert.equal(captured[2]?.resumeStrategy, "last-in-cwd");
    assert.equal(captured[2]?.resumeArg, undefined);
    store.close();
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("delete removes session history but preserves resume memory, and forget removes memory", async () => {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "codex-mux-delete-resume-test-"));
  const hostsFile = "hosts.local.json";

  try {
    await writeFile(path.join(repoRoot, hostsFile), JSON.stringify({
      hosts: [{
        id: "devbox",
        label: "Dev Box",
        sshAlias: "devbox",
        defaultCwd: "/home/you/projects/app",
        allowedCwds: ["/home/you/projects"],
        codexCommand: "codex",
        enabled: true,
        adapter: "ssh-tmux-codex"
      }]
    }));

    const store = new SessionStore("./.local/state/codex-mux.sqlite", repoRoot);
    store.upsertResumeMemory({
      id: "memory-1",
      hostId: "devbox",
      cwd: "/home/you/projects/app",
      sessionName: "Test-1",
      strategy: "session-id",
      resumeArg: "test-session-123",
      resumeArgPreview: "test-session-123",
      displayResumeCommand: "codex resume test-session-123",
      capturedAt: "2026-06-18T00:00:00.000Z",
      status: "available",
      createdAt: "2026-06-18T00:00:00.000Z",
      updatedAt: "2026-06-18T00:00:00.000Z"
    });
    const manager = new SessionManager({
      hostRegistry: HostRegistry.load(hostsFile, repoRoot),
      auditLog: { write() { /* test no-op */ } } as never,
      sessionStore: store,
      sshBatchMode: true,
      maxSessions: 8,
      maxSessionsPerHost: 4,
      idleTimeoutMs: 0,
      processFactory: () => new FakeTerminalProcess()
    });

    const session = manager.create({
      hostId: "devbox",
      cwd: "/home/you/projects/app",
      name: "Test-1",
      size: { cols: 120, rows: 32 },
      actor: "test"
    }, () => undefined);

    assert.equal(manager.deleteSession(session.id, "test", "delete-card", "delete-1").deleted, true);
    assert.equal(store.listSessions().length, 0);
    assert.equal(store.getAvailableResumeMemory("devbox", "/home/you/projects/app", "Test-1")?.resumeArg, "test-session-123");

    const forgotten = manager.forgetResumeMemory({
      hostId: "devbox",
      cwd: "/home/you/projects/app",
      sessionName: "Test-1",
      actor: "test"
    });
    assert.equal(forgotten?.status, "forgotten");
    assert.equal(store.getAvailableResumeMemory("devbox", "/home/you/projects/app", "Test-1"), null);
    store.close();
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("successful save and close without printed resume id stores last-in-cwd memory", async () => {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "codex-mux-save-close-test-"));
  const hostsFile = "hosts.local.json";
  let process: FakeTerminalProcess | undefined;

  try {
    await writeFile(path.join(repoRoot, hostsFile), JSON.stringify({
      hosts: [{
        id: "devbox",
        label: "Dev Box",
        sshAlias: "devbox",
        defaultCwd: "/home/you/projects/app",
        allowedCwds: ["/home/you/projects"],
        codexCommand: "codex",
        enabled: true,
        adapter: "ssh-tmux-codex"
      }]
    }));

    const store = new SessionStore("./.local/state/codex-mux.sqlite", repoRoot);
    const manager = new SessionManager({
      hostRegistry: HostRegistry.load(hostsFile, repoRoot),
      auditLog: { write() { /* test no-op */ } } as never,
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
      name: "Test-1",
      size: { cols: 120, rows: 32 },
      actor: "test"
    }, () => undefined);

    const saving = manager.requestSaveAndClose(session.id, "test", "save-1");
    assert.equal(saving.status, "saving-resume");
    await sleep(0);
    assert.deepEqual(process?.writes, ["/quit\r"]);

    process?.fail(0);
    const memory = store.getAvailableResumeMemory("devbox", "/home/you/projects/app", "Test-1");
    assert.equal(memory?.strategy, "last-in-cwd");
    assert.equal(memory?.displayResumeCommand, "codex resume --last");
    assert.equal(memory?.resumeArg, undefined);
    store.close();
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("parsed resume id stores session-id strategy", async () => {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "codex-mux-save-close-id-test-"));
  const hostsFile = "hosts.local.json";
  let process: FakeTerminalProcess | undefined;

  try {
    await writeFile(path.join(repoRoot, hostsFile), JSON.stringify({
      hosts: [{
        id: "devbox",
        label: "Dev Box",
        sshAlias: "devbox",
        defaultCwd: "/home/you/projects/app",
        allowedCwds: ["/home/you/projects"],
        codexCommand: "codex",
        enabled: true,
        adapter: "ssh-tmux-codex"
      }]
    }));

    const store = new SessionStore("./.local/state/codex-mux.sqlite", repoRoot);
    const manager = new SessionManager({
      hostRegistry: HostRegistry.load(hostsFile, repoRoot),
      auditLog: { write() { /* test no-op */ } } as never,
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
      name: "Test-1",
      size: { cols: 120, rows: 32 },
      actor: "test"
    }, () => undefined);

    manager.requestSaveAndClose(session.id, "test", "save-1");
    process?.emitData("To resume, run: codex resume test-session-123\r\n");
    process?.fail(0);
    const memory = store.getAvailableResumeMemory("devbox", "/home/you/projects/app", "Test-1");
    assert.equal(memory?.strategy, "session-id");
    assert.equal(memory?.resumeArg, "test-session-123");
    store.close();
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("save and close falls back to /exit and timeout does not claim resume saved", async () => {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "codex-mux-save-close-timeout-test-"));
  const hostsFile = "hosts.local.json";
  let process: FakeTerminalProcess | undefined;

  try {
    await writeFile(path.join(repoRoot, hostsFile), JSON.stringify({
      hosts: [{
        id: "devbox",
        label: "Dev Box",
        sshAlias: "devbox",
        defaultCwd: "/home/you/projects/app",
        allowedCwds: ["/home/you/projects"],
        codexCommand: "codex",
        enabled: true,
        adapter: "ssh-tmux-codex"
      }]
    }));

    const store = new SessionStore("./.local/state/codex-mux.sqlite", repoRoot);
    const manager = new SessionManager({
      hostRegistry: HostRegistry.load(hostsFile, repoRoot),
      auditLog: { write() { /* test no-op */ } } as never,
      sessionStore: store,
      sshBatchMode: true,
      maxSessions: 8,
      maxSessionsPerHost: 4,
      idleTimeoutMs: 0,
      saveCloseTimeoutMs: 60,
      processFactory: () => {
        process = new FakeTerminalProcess();
        return process;
      }
    });

    const session = manager.create({
      hostId: "devbox",
      cwd: "/home/you/projects/app",
      name: "Timeout",
      size: { cols: 120, rows: 32 },
      actor: "test"
    }, () => undefined);

    manager.requestSaveAndClose(session.id, "test", "save-1");
    await sleep(0);
    assert.deepEqual(process?.writes, ["/quit\r"]);
    await sleep(35);
    assert.deepEqual(process?.writes, ["/quit\r", "/exit\r"]);
    await sleep(50);
    const summary = manager.list().find((candidate) => candidate.id === session.id);
    assert.equal(summary?.status, "connected");
    assert.equal(summary?.resumeStatus, "not-captured");
    assert.match(summary?.errorMessage ?? "", /Codex did not exit after \/quit or \/exit/);
    const memory = store.getResumeMemory("devbox", "/home/you/projects/app", "Timeout");
    assert.equal(memory?.status, "not-captured");
    assert.equal(memory?.strategy, "unavailable");
    assert.equal(store.getAvailableResumeMemory("devbox", "/home/you/projects/app", "Timeout"), null);
    store.close();
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("manual process exit attempts resume capture from rolling output", async () => {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "codex-mux-manual-exit-resume-test-"));
  const hostsFile = "hosts.local.json";
  let process: FakeTerminalProcess | undefined;

  try {
    await writeFile(path.join(repoRoot, hostsFile), JSON.stringify({
      hosts: [{
        id: "devbox",
        label: "Dev Box",
        sshAlias: "devbox",
        defaultCwd: "/home/you/projects/app",
        allowedCwds: ["/home/you/projects"],
        codexCommand: "codex",
        enabled: true,
        adapter: "ssh-tmux-codex"
      }]
    }));

    const store = new SessionStore("./.local/state/codex-mux.sqlite", repoRoot);
    const manager = new SessionManager({
      hostRegistry: HostRegistry.load(hostsFile, repoRoot),
      auditLog: { write() { /* test no-op */ } } as never,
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

    manager.create({
      hostId: "devbox",
      cwd: "/home/you/projects/app",
      name: "Manual-Quit",
      size: { cols: 120, rows: 32 },
      actor: "test"
    }, () => undefined);

    process?.emitData("Resume this session with `codex resume manual-123`\n");
    process?.fail(0);
    const memory = store.getAvailableResumeMemory("devbox", "/home/you/projects/app", "Manual-Quit");
    assert.equal(memory?.strategy, "session-id");
    assert.equal(memory?.resumeArg, "manual-123");
    store.close();
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("manual normal exit without printed resume id stores last-in-cwd for named sessions", async () => {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "codex-mux-manual-last-resume-test-"));
  const hostsFile = "hosts.local.json";
  let process: FakeTerminalProcess | undefined;

  try {
    await writeFile(path.join(repoRoot, hostsFile), JSON.stringify({
      hosts: [{
        id: "devbox",
        label: "Dev Box",
        sshAlias: "devbox",
        defaultCwd: "/home/you/projects/app",
        allowedCwds: ["/home/you/projects"],
        codexCommand: "codex",
        enabled: true,
        adapter: "ssh-tmux-codex"
      }]
    }));

    const store = new SessionStore("./.local/state/codex-mux.sqlite", repoRoot);
    const manager = new SessionManager({
      hostRegistry: HostRegistry.load(hostsFile, repoRoot),
      auditLog: { write() { /* test no-op */ } } as never,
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

    manager.create({
      hostId: "devbox",
      cwd: "/home/you/projects/app",
      name: "Manual-Last",
      size: { cols: 120, rows: 32 },
      actor: "test"
    }, () => undefined);

    process?.fail(0);
    const memory = store.getAvailableResumeMemory("devbox", "/home/you/projects/app", "Manual-Last");
    assert.equal(memory?.strategy, "last-in-cwd");
    assert.equal(memory?.displayResumeCommand, "codex resume --last");
    store.close();
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("manual normal exit without explicit session name does not store resume memory", async () => {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "codex-mux-unnamed-exit-test-"));
  const hostsFile = "hosts.local.json";
  let process: FakeTerminalProcess | undefined;

  try {
    await writeFile(path.join(repoRoot, hostsFile), JSON.stringify({
      hosts: [{
        id: "devbox",
        label: "Dev Box",
        sshAlias: "devbox",
        defaultCwd: "/home/you/projects/app",
        allowedCwds: ["/home/you/projects"],
        codexCommand: "codex",
        enabled: true,
        adapter: "ssh-tmux-codex"
      }]
    }));

    const store = new SessionStore("./.local/state/codex-mux.sqlite", repoRoot);
    const manager = new SessionManager({
      hostRegistry: HostRegistry.load(hostsFile, repoRoot),
      auditLog: { write() { /* test no-op */ } } as never,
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

    manager.create({
      hostId: "devbox",
      cwd: "/home/you/projects/app",
      size: { cols: 120, rows: 32 },
      actor: "test"
    }, () => undefined);

    process?.fail(0);
    assert.deepEqual(store.listResumeMemory(), []);
    store.close();
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("external resume import validates logical binding and overwrite behavior", async () => {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "codex-mux-external-resume-import-test-"));
  const hostsFile = "hosts.local.json";

  try {
    await writeFile(path.join(repoRoot, hostsFile), JSON.stringify({
      hosts: [{
        id: "myproject-local",
        label: "MyProject local",
        defaultCwd: "/Users/you/Projects/MyProject",
        allowedCwds: ["/Users/you/Projects/MyProject"],
        codexCommand: "codex",
        tmuxPrefix: "codex-mux-local",
        enabled: true,
        adapter: "local-tmux-codex"
      }, {
        id: "disabled-local",
        label: "Disabled local",
        defaultCwd: "/Users/you/Projects/Disabled",
        allowedCwds: ["/Users/you/Projects/Disabled"],
        codexCommand: "codex",
        enabled: false,
        adapter: "local-tmux-codex"
      }]
    }));

    const store = new SessionStore("./.local/state/codex-mux.sqlite", repoRoot);
    const manager = new SessionManager({
      hostRegistry: HostRegistry.load(hostsFile, repoRoot),
      auditLog: { write() { /* test no-op */ } } as never,
      sessionStore: store,
      sshBatchMode: true,
      maxSessions: 8,
      maxSessionsPerHost: 4,
      idleTimeoutMs: 0,
      processFactory: () => new FakeTerminalProcess()
    });

    const sessionId = "00000000-0000-0000-0000-000000000000";
    const imported = manager.importExternalResumeMemory({
      hostId: "myproject-local",
      cwd: "/Users/you/Projects/MyProject",
      sessionName: "myproject",
      pastedResumeCommand: `codex resume ${sessionId}`,
      note: "Imported from terminal session before codex-mux",
      actor: "test"
    });

    assert.equal(imported.strategy, "session-id");
    assert.equal(imported.source, "external-import");
    assert.equal(imported.resumeArg, undefined);
    assert.equal(imported.resumeArgPreview, "00000000...0000");
    assert.equal(imported.note, "Imported from terminal session before codex-mux");

    const persisted = store.getAvailableResumeMemory("myproject-local", "/Users/you/Projects/MyProject", "myproject");
    assert.equal(persisted?.resumeArg, sessionId);
    assert.equal(persisted?.displayResumeCommand, `codex resume ${sessionId}`);
    assert.equal(persisted?.source, "external-import");

    assert.throws(() => manager.importExternalResumeMemory({
      hostId: "myproject-local",
      cwd: "/Users/you/Projects/MyProject",
      sessionName: "",
      sessionId,
      actor: "test"
    }), /sessionName is required/);
    assert.throws(() => manager.importExternalResumeMemory({
      hostId: "disabled-local",
      cwd: "/Users/you/Projects/Disabled",
      sessionName: "disabled",
      sessionId,
      actor: "test"
    }), /Host is disabled/);
    assert.throws(() => manager.importExternalResumeMemory({
      hostId: "myproject-local",
      cwd: "/Users/you/Projects/Other",
      sessionName: "myproject",
      sessionId,
      actor: "test"
    }), /outside allowlist/);
    assert.throws(() => manager.importExternalResumeMemory({
      hostId: "myproject-local",
      cwd: "/Users/you/Projects/MyProject",
      sessionName: "myproject",
      sessionId: "11111111-2222-3333-4444-555555555555",
      actor: "test"
    }), /already exists/);

    const overwritten = manager.importExternalResumeMemory({
      hostId: "myproject-local",
      cwd: "/Users/you/Projects/MyProject",
      sessionName: "myproject",
      sessionId: "11111111-2222-3333-4444-555555555555",
      overwrite: true,
      actor: "test"
    });
    assert.equal(overwritten.resumeArgPreview, "11111111...5555");
    assert.equal(store.getAvailableResumeMemory("myproject-local", "/Users/you/Projects/MyProject", "myproject")?.resumeArg,
      "11111111-2222-3333-4444-555555555555");
    store.close();
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("imported resume memory starts with validated session id while list output is redacted", async () => {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "codex-mux-external-resume-start-test-"));
  const hostsFile = "hosts.local.json";
  const captured: TerminalProcessFactoryInput[] = [];

  try {
    await writeFile(path.join(repoRoot, hostsFile), JSON.stringify({
      hosts: [{
        id: "myproject-local",
        label: "MyProject local",
        defaultCwd: "/Users/you/Projects/MyProject",
        allowedCwds: ["/Users/you/Projects/MyProject"],
        codexCommand: "codex",
        enabled: true,
        adapter: "local-tmux-codex"
      }]
    }));

    const store = new SessionStore("./.local/state/codex-mux.sqlite", repoRoot);
    const manager = new SessionManager({
      hostRegistry: HostRegistry.load(hostsFile, repoRoot),
      auditLog: { write() { /* test no-op */ } } as never,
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

    const sessionId = "00000000-0000-0000-0000-000000000000";
    manager.importExternalResumeMemory({
      hostId: "myproject-local",
      cwd: "/Users/you/Projects/MyProject",
      sessionName: "myproject",
      sessionId,
      actor: "test"
    });

    const listed = manager.listResumeMemory()[0];
    assert.equal(listed?.source, "external-import");
    assert.equal(listed?.resumeArg, undefined);
    assert.equal(listed?.displayResumeCommand, "codex resume 00000000...0000");

    manager.create({
      hostId: "myproject-local",
      cwd: "/Users/you/Projects/MyProject",
      name: "myproject",
      size: { cols: 120, rows: 32 },
      actor: "test",
      resumeMode: "auto"
    }, () => undefined);
    manager.create({
      hostId: "myproject-local",
      cwd: "/Users/you/Projects/MyProject",
      name: "myproject",
      size: { cols: 120, rows: 32 },
      actor: "test",
      resumeMode: "fresh"
    }, () => undefined);

    assert.equal(captured[0]?.resumeStrategy, "session-id");
    assert.equal(captured[0]?.resumeArg, sessionId);
    assert.equal(captured[1]?.resumeStrategy, undefined);
    assert.equal(captured[1]?.resumeArg, undefined);

    const marker = path.join(repoRoot, "project-file.txt");
    await writeFile(marker, "project content");
    const forgotten = manager.forgetResumeMemory({
      hostId: "myproject-local",
      cwd: "/Users/you/Projects/MyProject",
      sessionName: "myproject",
      actor: "test"
    });
    assert.equal(forgotten?.status, "forgotten");
    assert.equal(store.getAvailableResumeMemory("myproject-local", "/Users/you/Projects/MyProject", "myproject"), null);
    assert.equal(await readFile(marker, "utf8"), "project content");
    store.close();
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("external resume memory is keyed by exact target cwd and session name", async () => {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "codex-mux-external-resume-key-test-"));
  const hostsFile = "hosts.local.json";

  try {
    await writeFile(path.join(repoRoot, hostsFile), JSON.stringify({
      hosts: [{
        id: "app-a-local",
        label: "App A local",
        defaultCwd: "/Users/you/Projects/AppA",
        allowedCwds: ["/Users/you/Projects/AppA", "/Users/you/Projects/AppA/nested"],
        codexCommand: "codex",
        enabled: true,
        adapter: "local-tmux-codex"
      }, {
        id: "app-b-local",
        label: "App B local",
        defaultCwd: "/Users/you/Projects/AppB",
        allowedCwds: ["/Users/you/Projects/AppB"],
        codexCommand: "codex",
        enabled: true,
        adapter: "local-tmux-codex"
      }]
    }));

    const store = new SessionStore("./.local/state/codex-mux.sqlite", repoRoot);
    const manager = new SessionManager({
      hostRegistry: HostRegistry.load(hostsFile, repoRoot),
      auditLog: { write() { /* test no-op */ } } as never,
      sessionStore: store,
      sshBatchMode: true,
      maxSessions: 8,
      maxSessionsPerHost: 4,
      idleTimeoutMs: 0,
      processFactory: () => new FakeTerminalProcess()
    });

    manager.importExternalResumeMemory({
      hostId: "app-a-local",
      cwd: "/Users/you/Projects/AppA",
      sessionName: "work",
      sessionId: "00000000-0000-0000-0000-000000000001",
      actor: "test"
    });
    manager.importExternalResumeMemory({
      hostId: "app-a-local",
      cwd: "/Users/you/Projects/AppA/nested",
      sessionName: "work",
      sessionId: "00000000-0000-0000-0000-000000000002",
      actor: "test"
    });
    manager.importExternalResumeMemory({
      hostId: "app-a-local",
      cwd: "/Users/you/Projects/AppA",
      sessionName: "other",
      sessionId: "00000000-0000-0000-0000-000000000003",
      actor: "test"
    });
    manager.importExternalResumeMemory({
      hostId: "app-b-local",
      cwd: "/Users/you/Projects/AppB",
      sessionName: "work",
      sessionId: "00000000-0000-0000-0000-000000000004",
      actor: "test"
    });

    assert.equal(store.getAvailableResumeMemory("app-a-local", "/Users/you/Projects/AppA", "work")?.resumeArg?.endsWith("0001"), true);
    assert.equal(store.getAvailableResumeMemory("app-a-local", "/Users/you/Projects/AppA/nested", "work")?.resumeArg?.endsWith("0002"), true);
    assert.equal(store.getAvailableResumeMemory("app-a-local", "/Users/you/Projects/AppA", "other")?.resumeArg?.endsWith("0003"), true);
    assert.equal(store.getAvailableResumeMemory("app-b-local", "/Users/you/Projects/AppB", "work")?.resumeArg?.endsWith("0004"), true);
    assert.equal(new Set(store.listResumeMemory().map((memory) => memory.id)).size, 4);
    store.close();
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("missing local tmux blocks local session creation without not-captured resume memory", async () => {
  if (resolveTmuxExecutable("")) return;
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "codex-mux-missing-local-tmux-create-test-"));
  const hostsFile = "hosts.local.json";

  try {
    const cwd = path.join(repoRoot, "project");
    await writeFile(path.join(repoRoot, "hosts.local.json"), JSON.stringify({
      hosts: [{
        id: "local-project",
        label: "Local Project",
        defaultCwd: cwd,
        allowedCwds: [cwd],
        codexCommand: "codex",
        enabled: true,
        adapter: "local-tmux-codex"
      }]
    }));

    const store = new SessionStore("./.local/state/codex-mux.sqlite", repoRoot);
    const manager = new SessionManager({
      hostRegistry: HostRegistry.load(hostsFile, repoRoot),
      auditLog: { write() { /* test no-op */ } } as never,
      sessionStore: store,
      sshBatchMode: true,
      maxSessions: 8,
      maxSessionsPerHost: 4,
      idleTimeoutMs: 0
    });

    assert.throws(() => manager.create({
      hostId: "local-project",
      cwd,
      name: "work",
      size: { cols: 120, rows: 32 },
      actor: "test",
      preflightSkipped: true
    }, () => undefined), /brew install tmux/);
    assert.equal(manager.list().length, 0);
    assert.equal(manager.listResumeMemory().length, 0);
    store.close();
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("clearing not-captured resume memory preserves available imported memory", async () => {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "codex-mux-clear-not-captured-test-"));

  try {
    const store = new SessionStore("./.local/state/codex-mux.sqlite", repoRoot);
    const now = "2026-06-23T12:00:00.000Z";
    store.upsertResumeMemory({
      id: "available-memory",
      hostId: "local-project",
      cwd: "/Users/you/Projects/App",
      sessionName: "work",
      strategy: "session-id",
      resumeArg: "00000000-0000-0000-0000-000000000001",
      resumeArgPreview: "00000000...0001",
      displayResumeCommand: "codex resume 00000000-0000-0000-0000-000000000001",
      status: "available",
      source: "external-import",
      createdAt: now,
      updatedAt: now
    });
    store.upsertResumeMemory({
      id: "not-captured-memory",
      hostId: "local-project",
      cwd: "/Users/you/Projects/App",
      sessionName: "failed",
      strategy: "unavailable",
      status: "not-captured",
      source: "captured",
      reason: "startup failed",
      createdAt: now,
      updatedAt: now
    });

    const cleared = store.clearNotCapturedResumeMemory();
    assert.equal(cleared.length, 1);
    assert.equal(cleared[0]?.status, "forgotten");
    assert.equal(store.getAvailableResumeMemory("local-project", "/Users/you/Projects/App", "work")?.status, "available");
    assert.equal(store.getResumeMemory("local-project", "/Users/you/Projects/App", "failed")?.status, "forgotten");
    store.close();
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("sendPrompt rejects empty data without writing to the terminal", async () => {
  const { manager, process, cleanup } = await createPromptTestManager();

  try {
    const session = manager.create({
      hostId: "devbox",
      cwd: "/home/you/projects/app",
      name: "Prompt Test",
      size: { cols: 120, rows: 32 },
      actor: "test"
    }, () => undefined);

    await assert.rejects(() => manager.sendPrompt({
      sessionId: session.id,
      data: "   \n\t",
      actor: "test",
      pressEnter: true,
      bracketedPaste: true
    }), /Prompt data is required/);
    assert.deepEqual(process.writes, []);
  } finally {
    await cleanup();
  }
});

test("sendPrompt rejects null bytes and over-limit data", async () => {
  const { manager, process, cleanup } = await createPromptTestManager({ maxBytes: 8 });

  try {
    const session = manager.create({
      hostId: "devbox",
      cwd: "/home/you/projects/app",
      name: "Prompt Test",
      size: { cols: 120, rows: 32 },
      actor: "test"
    }, () => undefined);

    await assert.rejects(() => manager.sendPrompt({
      sessionId: session.id,
      data: "hello\u0000there",
      actor: "test",
      pressEnter: false,
      bracketedPaste: false
    }), /null bytes/);
    await assert.rejects(() => manager.sendPrompt({
      sessionId: session.id,
      data: "123456789",
      actor: "test",
      pressEnter: false,
      bracketedPaste: false
    }), /exceeds 8 bytes/);
    assert.deepEqual(process.writes, []);
  } finally {
    await cleanup();
  }
});

test("sendPrompt chunks large data without bracketed paste markers", async () => {
  const { manager, process, cleanup } = await createPromptTestManager({ chunkBytes: 4 });

  try {
    const session = manager.create({
      hostId: "devbox",
      cwd: "/home/you/projects/app",
      name: "Prompt Test",
      size: { cols: 120, rows: 32 },
      actor: "test"
    }, () => undefined);
    const progress: Array<{ sentBytes: number; totalBytes: number }> = [];

    await manager.sendPrompt({
      sessionId: session.id,
      data: "abcdefghi",
      actor: "test",
      pressEnter: false,
      bracketedPaste: false,
      onProgress: (event) => progress.push(event)
    });

    assert.deepEqual(process.writes, ["abcd", "efgh", "i"]);
    assert.deepEqual(progress.at(-1), { sentBytes: 9, totalBytes: 9 });
  } finally {
    await cleanup();
  }
});

test("sendPrompt uses bracketed paste markers and optional final Enter", async () => {
  const { manager, process, cleanup } = await createPromptTestManager({ chunkBytes: 64 });

  try {
    const session = manager.create({
      hostId: "devbox",
      cwd: "/home/you/projects/app",
      name: "Prompt Test",
      size: { cols: 120, rows: 32 },
      actor: "test"
    }, () => undefined);

    await manager.sendPrompt({
      sessionId: session.id,
      data: "hello",
      actor: "test",
      pressEnter: true,
      bracketedPaste: true
    });
    assert.deepEqual(process.writes, ["\x1b[200~", "hello", "\x1b[201~", "\r"]);

    process.writes = [];
    await manager.sendPrompt({
      sessionId: session.id,
      data: "hello",
      actor: "test",
      pressEnter: false,
      bracketedPaste: true
    });
    assert.deepEqual(process.writes, ["\x1b[200~", "hello", "\x1b[201~"]);
  } finally {
    await cleanup();
  }
});

test("savePromptSpecificationAndSendReference writes inside local project and sends only the reference", async () => {
  const { manager, process, projectRoot, cleanup } = await createLocalPromptTestManager();

  try {
    const session = manager.create({
      hostId: "local-project",
      cwd: projectRoot,
      name: "Prompt Test",
      size: { cols: 120, rows: 32 },
      actor: "test"
    }, () => undefined);

    const saved = await manager.savePromptSpecificationAndSendReference({
      sessionId: session.id,
      data: "Build the feature.\n\nPreserve Unicode: café",
      destinationDirectory: ".codex/specifications",
      filename: "2026-07-14-1200-feature.md",
      referenceInstruction: "Read .codex/specifications/2026-07-14-1200-feature.md",
      actor: "test",
      pressEnter: true,
      bracketedPaste: true
    });

    assert.equal(saved.relativePath, ".codex/specifications/2026-07-14-1200-feature.md");
    assert.ok((await realpath(saved.absolutePath)).startsWith(await realpath(projectRoot)));
    const savedText = await readFile(saved.absolutePath, "utf8");
    assert.match(savedText, /Build the feature/);
    assert.match(savedText, /café/);
    assert.doesNotMatch(process.writes.join(""), /Build the feature/);
    assert.deepEqual(process.writes, [
      "\x1b[200~",
      "Read .codex/specifications/2026-07-14-1200-feature.md",
      "\x1b[201~",
      "\r"
    ]);
  } finally {
    await cleanup();
  }
});

test("savePromptSpecificationAndSendReference rejects traversal before terminal delivery", async () => {
  const { manager, process, projectRoot, cleanup } = await createLocalPromptTestManager();

  try {
    const session = manager.create({
      hostId: "local-project",
      cwd: projectRoot,
      name: "Prompt Test",
      size: { cols: 120, rows: 32 },
      actor: "test"
    }, () => undefined);

    await assert.rejects(() => manager.savePromptSpecificationAndSendReference({
      sessionId: session.id,
      data: "secret task",
      destinationDirectory: "../outside",
      filename: "task.md",
      referenceInstruction: "Read outside/task.md",
      actor: "test",
      pressEnter: true,
      bracketedPaste: true
    }), /escape the project root/);
    assert.deepEqual(process.writes, []);
  } finally {
    await cleanup();
  }
});

test("savePromptSpecificationAndSendReference allocates unique filenames", async () => {
  const { manager, projectRoot, cleanup } = await createLocalPromptTestManager();

  try {
    const session = manager.create({
      hostId: "local-project",
      cwd: projectRoot,
      name: "Prompt Test",
      size: { cols: 120, rows: 32 },
      actor: "test"
    }, () => undefined);

    const first = await manager.savePromptSpecificationAndSendReference({
      sessionId: session.id,
      data: "first",
      destinationDirectory: ".codex/specifications",
      filename: "task.md",
      referenceInstruction: "Read .codex/specifications/task.md",
      actor: "test",
      pressEnter: false,
      bracketedPaste: false
    });
    const second = await manager.savePromptSpecificationAndSendReference({
      sessionId: session.id,
      data: "second",
      destinationDirectory: ".codex/specifications",
      filename: "task.md",
      referenceInstruction: "Read .codex/specifications/task-2.md",
      actor: "test",
      pressEnter: false,
      bracketedPaste: false
    });

    assert.equal(first.relativePath, ".codex/specifications/task.md");
    assert.equal(second.relativePath, ".codex/specifications/task-2.md");
  } finally {
    await cleanup();
  }
});

test("sendPrompt audit metadata omits prompt body", async () => {
  const auditEvents: unknown[] = [];
  const { manager, cleanup } = await createPromptTestManager({
    auditLog: { write(event: unknown) { auditEvents.push(event); } }
  });

  try {
    const session = manager.create({
      hostId: "devbox",
      cwd: "/home/you/projects/app",
      name: "Prompt Test",
      size: { cols: 120, rows: 32 },
      actor: "test"
    }, () => undefined);

    await manager.sendPrompt({
      sessionId: session.id,
      data: "SECRET_PROMPT_BODY",
      actor: "test",
      pressEnter: true,
      bracketedPaste: true
    });

    const auditJson = JSON.stringify(auditEvents);
    assert.doesNotMatch(auditJson, /SECRET_PROMPT_BODY/);
    assert.match(auditJson, /"byteCount":18/);
    assert.match(auditJson, /"lineCount":1/);
  } finally {
    await cleanup();
  }
});

test("concurrent sendPrompt requests do not interleave", async () => {
  const { manager, process, cleanup } = await createPromptTestManager({ chunkBytes: 4, chunkDelayMs: 20 });

  try {
    const session = manager.create({
      hostId: "devbox",
      cwd: "/home/you/projects/app",
      name: "Prompt Test",
      size: { cols: 120, rows: 32 },
      actor: "test"
    }, () => undefined);

    const first = manager.sendPrompt({
      sessionId: session.id,
      data: "abcdefgh",
      actor: "test",
      pressEnter: false,
      bracketedPaste: false
    });
    await assert.rejects(() => manager.sendPrompt({
      sessionId: session.id,
      data: "1234",
      actor: "test",
      pressEnter: false,
      bracketedPaste: false
    }), /already in progress/);
    await first;

    assert.deepEqual(process.writes, ["abcd", "efgh"]);
  } finally {
    await cleanup();
  }
});

class FakeTerminalProcess implements TerminalProcess {
  disposed = false;
  killed = false;
  writes: string[] = [];
  resizes: TerminalSize[] = [];
  private dataCallback: ((data: string) => void) | undefined;
  private exitCallback: ((exit: TerminalExit) => void) | undefined;

  write(data: string): void {
    this.writes.push(data);
  }
  resize(cols: number, rows: number): void {
    this.resizes.push({ cols, rows });
  }
  dispose(): void {
    this.disposed = true;
  }
  kill(): void {
    this.killed = true;
  }
  onData(callback: (data: string) => void): void {
    this.dataCallback = callback;
  }
  onExit(callback: (exit: TerminalExit) => void): void {
    this.exitCallback = callback;
  }
  emitData(data: string): void {
    this.dataCallback?.(data);
  }
  fail(exitCode: number): void {
    this.exitCallback?.({ exitCode, signal: null });
  }
}

async function createPromptTestManager(options: {
  maxBytes?: number;
  chunkBytes?: number;
  chunkDelayMs?: number;
  auditLog?: { write(event: unknown): void };
} = {}): Promise<{ manager: SessionManager; process: FakeTerminalProcess; cleanup(): Promise<void> }> {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "codex-mux-prompt-test-"));
  const hostsFile = "hosts.local.json";
  await writeFile(path.join(repoRoot, hostsFile), JSON.stringify({
    hosts: [{
      id: "devbox",
      label: "Dev Box",
      sshAlias: "devbox",
      defaultCwd: "/home/you/projects/app",
      allowedCwds: ["/home/you/projects"],
      codexCommand: "codex",
      enabled: true,
      adapter: "ssh-tmux-codex"
    }]
  }));

  const process = new FakeTerminalProcess();
  const manager = new SessionManager({
    hostRegistry: HostRegistry.load(hostsFile, repoRoot),
    auditLog: (options.auditLog ?? { write() { /* test no-op */ } }) as never,
    sshBatchMode: true,
    maxSessions: 8,
    maxSessionsPerHost: 4,
    idleTimeoutMs: 0,
    promptPaste: {
      maxBytes: options.maxBytes ?? 1024,
      chunkBytes: options.chunkBytes ?? 4096,
      chunkDelayMs: options.chunkDelayMs ?? 0
    },
    processFactory: () => process
  });

  return {
    manager,
    process,
    cleanup: async () => {
      manager.close();
      await rm(repoRoot, { recursive: true, force: true });
    }
  };
}

async function createLocalPromptTestManager(): Promise<{ manager: SessionManager; process: FakeTerminalProcess; projectRoot: string; cleanup(): Promise<void> }> {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "codex-mux-local-prompt-test-"));
  const projectRoot = path.join(repoRoot, "Projects", "App");
  const hostsFile = "hosts.local.json";
  await mkdir(projectRoot, { recursive: true });
  await writeFile(path.join(repoRoot, hostsFile), JSON.stringify({
    hosts: [{
      id: "local-project",
      label: "Local Project",
      defaultCwd: projectRoot,
      allowedCwds: [projectRoot],
      codexCommand: "codex",
      enabled: true,
      adapter: "local-tmux-codex",
      tmuxPrefix: "codex-mux-local"
    }]
  }));

  const process = new FakeTerminalProcess();
  const manager = new SessionManager({
    hostRegistry: HostRegistry.load(hostsFile, repoRoot),
    auditLog: { write() { /* test no-op */ } } as never,
    sshBatchMode: true,
    maxSessions: 8,
    maxSessionsPerHost: 4,
    idleTimeoutMs: 0,
    promptPaste: {
      maxBytes: 1024,
      chunkBytes: 4096,
      chunkDelayMs: 0
    },
    processFactory: () => process
  });

  return {
    manager,
    process,
    projectRoot,
    cleanup: async () => {
      manager.close();
      await rm(repoRoot, { recursive: true, force: true });
    }
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
