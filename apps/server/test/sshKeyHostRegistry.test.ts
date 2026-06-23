import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildApp } from "../src/app.js";
import type { AppEnv } from "../src/config/env.js";
import { HostRegistry } from "../src/config/hostRegistry.js";
import { listLocalProjects } from "../src/config/localProjects.js";
import { SshKeyRegistry } from "../src/config/sshKeyRegistry.js";
import { SessionManager, type TerminalProcessFactoryInput } from "../src/sessions/SessionManager.js";
import type { TerminalExit, TerminalProcess } from "../src/sessions/TerminalProcess.js";

test("structured host registry resolves only server-side key IDs and never summarizes key paths", async () => {
  const repoRoot = await makeTempRepo();
  try {
    const sshKeys = SshKeyRegistry.load("./config/ssh-keys.local.json", repoRoot);
    const hosts = HostRegistry.loadWithOptions("./config/hosts.local.json", repoRoot, {
      enableAppServer: false,
      sshKeyRegistry: sshKeys
    });

    const host = hosts.getEnabled("oci-codex-1");
    assert.equal(host.ssh?.identityKeyId, "oci-key-2026-01-02");
    assert.equal(host.ssh?.resolvedIdentityKeyPath, path.join(repoRoot, ".local/ssh-keys/oci-key-2026-01-02.key"));

    const summary = hosts.list().find((candidate) => candidate.id === "oci-codex-1");
    assert.equal(summary?.sshMode, "structured");
    assert.equal(summary?.ssh?.identityKeyId, "oci-key-2026-01-02");
    assert.equal(summary?.connectionSummary, "opc@203.0.113.10 -p 22 using key oci-key-2026-01-02");
    assert.equal(summary?.connectionSummary?.includes("opc@203.0.113.10:22"), false);
    assert.equal(JSON.stringify(summary).includes("resolvedIdentityKeyPath"), false);
    assert.equal(JSON.stringify(summary).includes(".local/ssh-keys"), false);
    assert.equal(hosts.isKeyReferencedByEnabledHost("oci-key-2026-01-02"), true);
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("key deletion API is blocked when an enabled host references the key", async () => {
  const repoRoot = await makeTempRepo();
  const token = "test-owner-token-1234567890";
  const env = {
    NODE_ENV: "test",
    CODEX_MUX_HOST: "127.0.0.1",
    CODEX_MUX_PORT: 0,
    CODEX_MUX_PUBLIC_ORIGIN: "http://127.0.0.1:5173",
    CODEX_MUX_OWNER_TOKEN: token,
    CODEX_MUX_HOSTS_FILE: "./config/hosts.local.json",
    CODEX_MUX_SSH_KEYS_FILE: "./config/ssh-keys.local.json",
    CODEX_MUX_AUDIT_LOG: "./.local/audit/audit.jsonl",
    CODEX_MUX_DB_FILE: "./.local/state/codex-mux.sqlite",
    CODEX_MUX_SSH_BATCH_MODE: "true",
    CODEX_MUX_ALLOW_NON_LOOPBACK: "false",
    CODEX_MUX_ENABLE_APP_SERVER: "false",
    CODEX_MUX_ENABLE_MOCK_HOST: "false",
    CODEX_MUX_MAX_SESSIONS: 8,
    CODEX_MUX_MAX_SESSIONS_PER_HOST: 4,
    CODEX_MUX_IDLE_TIMEOUT_MS: 0,
    CODEX_MUX_MAX_INPUT_BYTES: 16_384,
    sshBatchMode: true,
    allowNonLoopbackBind: false,
    enableAppServer: false,
    enableMockHost: false,
    repoRoot
  } as AppEnv;

  const app = await buildApp(env);
  try {
    const response = await app.inject({
      method: "DELETE",
      url: "/api/ssh-keys/oci-key-2026-01-02",
      headers: { Authorization: `Bearer ${token}` }
    });
    assert.equal(response.statusCode, 409);
    assert.match(response.body, /referenced by an enabled saved host/);
    assert.equal(fs.existsSync(path.join(repoRoot, ".local/ssh-keys/oci-key-2026-01-02.key")), true);
  } finally {
    await app.close();
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("structured host validation rejects unsafe host fields", async () => {
  const repoRoot = await makeTempRepo();
  try {
    const sshKeys = SshKeyRegistry.load("./config/ssh-keys.local.json", repoRoot);
    writeHosts(repoRoot, [{
      id: "bad-host",
      label: "Bad Host",
      adapter: "ssh-tmux-codex",
      enabled: true,
      ssh: {
        host: "203.0.113.10;rm",
        port: 22,
        user: "opc",
        identityKeyId: "oci-key-2026-01-02"
      },
      defaultCwd: "/home/opc",
      allowedCwds: ["/home/opc"],
      codexCommand: "codex"
    }]);

    assert.throws(() => HostRegistry.loadWithOptions("./config/hosts.local.json", repoRoot, {
      enableAppServer: false,
      sshKeyRegistry: sshKeys
    }), /SSH host contains unsafe characters|safe hostname/);
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("local project targets load without SSH identity and reject SSH fields", async () => {
  const repoRoot = await makeTempRepo();
  const localRoot = path.join(repoRoot, "Projects");
  const projectPath = path.join(localRoot, "codex-mux");
  try {
    fs.mkdirSync(projectPath, { recursive: true });
    const sshKeys = SshKeyRegistry.load("./config/ssh-keys.local.json", repoRoot);
    writeHosts(repoRoot, [{
      id: "local-codex-mux",
      label: "codex-mux local",
      adapter: "local-tmux-codex",
      enabled: true,
      defaultCwd: projectPath,
      allowedCwds: [projectPath],
      codexCommand: "codex",
      tmuxPrefix: "codex-mux-local"
    }, {
      id: "oci-codex-1",
      label: "OCI Codex Host",
      adapter: "ssh-tmux-codex",
      enabled: false,
      ssh: {
        host: "203.0.113.10",
        port: 22,
        user: "opc",
        identityKeyId: "oci-key-2026-01-02"
      },
      defaultCwd: "/home/opc",
      allowedCwds: ["/home/opc"],
      codexCommand: "codex"
    }]);

    const hosts = HostRegistry.loadWithOptions("./config/hosts.local.json", repoRoot, {
      enableAppServer: false,
      sshKeyRegistry: sshKeys,
      localProjectRoots: [localRoot]
    });
    const summary = hosts.list().find((candidate) => candidate.id === "local-codex-mux");
    assert.equal(summary?.sshMode, "local");
    assert.equal(summary?.connectionSummary, "Local Mac project; no SSH");
    assert.equal(JSON.stringify(summary).includes("identityKeyId"), false);
    assert.equal(hosts.assertAllowedCwd(hosts.getEnabled("local-codex-mux"), projectPath), projectPath);

    writeHosts(repoRoot, [{
      id: "bad-local",
      label: "Bad Local",
      adapter: "local-tmux-codex",
      enabled: true,
      sshAlias: "devbox",
      defaultCwd: projectPath,
      allowedCwds: [projectPath],
      codexCommand: "codex"
    }]);
    assert.throws(() => HostRegistry.loadWithOptions("./config/hosts.local.json", repoRoot, {
      enableAppServer: false,
      sshKeyRegistry: sshKeys,
      localProjectRoots: [localRoot]
    }), /must not define sshAlias or structured ssh/);
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("local project validation rejects root and paths outside configured roots", async () => {
  const repoRoot = await makeTempRepo();
  const localRoot = path.join(repoRoot, "Projects");
  const projectPath = path.join(localRoot, "app");
  try {
    fs.mkdirSync(projectPath, { recursive: true });
    const sshKeys = SshKeyRegistry.load("./config/ssh-keys.local.json", repoRoot);
    writeHosts(repoRoot, [{
      id: "bad-root",
      label: "Bad Root",
      adapter: "local-tmux-codex",
      enabled: true,
      defaultCwd: "/",
      allowedCwds: ["/"],
      codexCommand: "codex"
    }]);
    assert.throws(() => HostRegistry.loadWithOptions("./config/hosts.local.json", repoRoot, {
      enableAppServer: false,
      sshKeyRegistry: sshKeys,
      localProjectRoots: [localRoot]
    }), /filesystem root/);

    writeHosts(repoRoot, [{
      id: "bad-outside",
      label: "Bad Outside",
      adapter: "local-tmux-codex",
      enabled: true,
      defaultCwd: path.join(repoRoot, "elsewhere"),
      allowedCwds: [path.join(repoRoot, "elsewhere")],
      codexCommand: "codex"
    }]);
    assert.throws(() => HostRegistry.loadWithOptions("./config/hosts.local.json", repoRoot, {
      enableAppServer: false,
      sshKeyRegistry: sshKeys,
      localProjectRoots: [localRoot]
    }), /outside CODEX_MUX_LOCAL_PROJECT_ROOTS/);
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("local project discovery lists immediate safe directories and skips symlinks", async () => {
  const repoRoot = await makeTempRepo();
  const localRoot = path.join(repoRoot, "Projects");
  const projectPath = path.join(localRoot, "app");
  const symlinkPath = path.join(localRoot, "linked-app");
  try {
    await mkdir(projectPath, { recursive: true });
    await mkdir(path.join(localRoot, ".hidden"), { recursive: true });
    await symlink(projectPath, symlinkPath);
    const sshKeys = SshKeyRegistry.load("./config/ssh-keys.local.json", repoRoot);
    writeHosts(repoRoot, [{
      id: "local-app",
      label: "Local App",
      adapter: "local-tmux-codex",
      enabled: true,
      defaultCwd: projectPath,
      allowedCwds: [projectPath],
      codexCommand: "codex"
    }, {
      id: "oci-codex-1",
      label: "OCI Codex Host",
      adapter: "ssh-tmux-codex",
      enabled: false,
      ssh: {
        host: "203.0.113.10",
        port: 22,
        user: "opc",
        identityKeyId: "oci-key-2026-01-02"
      },
      defaultCwd: "/home/opc",
      allowedCwds: ["/home/opc"],
      codexCommand: "codex"
    }]);
    const hosts = HostRegistry.loadWithOptions("./config/hosts.local.json", repoRoot, {
      enableAppServer: false,
      sshKeyRegistry: sshKeys,
      localProjectRoots: [localRoot]
    });
    const projects = listLocalProjects([localRoot], hosts);
    assert.deepEqual(projects.map((project) => project.name), ["app"]);
    assert.equal(projects[0]?.absolutePath, projectPath);
    assert.equal(projects[0]?.allowlisted, true);
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("disabled structured hosts may be staged before key import, but enabled hosts require an enabled key", async () => {
  const repoRoot = await makeTempRepo({ includeKey: false });
  try {
    const sshKeys = SshKeyRegistry.load("./config/ssh-keys.local.json", repoRoot);
    writeHosts(repoRoot, [{
      id: "future-host",
      label: "Future Host",
      adapter: "ssh-tmux-codex",
      enabled: false,
      ssh: {
        host: "203.0.113.10",
        port: 22,
        user: "opc",
        identityKeyId: "future-key"
      },
      defaultCwd: "/home/opc",
      allowedCwds: ["/home/opc"],
      codexCommand: "codex"
    }]);
    assert.doesNotThrow(() => HostRegistry.loadWithOptions("./config/hosts.local.json", repoRoot, {
      enableAppServer: false,
      sshKeyRegistry: sshKeys
    }));

    writeHosts(repoRoot, [{
      id: "future-host",
      label: "Future Host",
      adapter: "ssh-tmux-codex",
      enabled: true,
      ssh: {
        host: "203.0.113.10",
        port: 22,
        user: "opc",
        identityKeyId: "future-key"
      },
      defaultCwd: "/home/opc",
      allowedCwds: ["/home/opc"],
      codexCommand: "codex"
    }]);
    assert.throws(() => HostRegistry.loadWithOptions("./config/hosts.local.json", repoRoot, {
      enableAppServer: false,
      sshKeyRegistry: sshKeys
    }), /Unknown SSH key id: future-key/);
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("session creation passes saved structured host identity to the server-side process factory", async () => {
  const repoRoot = await makeTempRepo();
  try {
    const sshKeys = SshKeyRegistry.load("./config/ssh-keys.local.json", repoRoot);
    const hosts = HostRegistry.loadWithOptions("./config/hosts.local.json", repoRoot, {
      enableAppServer: false,
      sshKeyRegistry: sshKeys
    });
    let captured: TerminalProcessFactoryInput | undefined;
    const manager = new SessionManager({
      hostRegistry: hosts,
      auditLog: { write() { /* test no-op */ } } as never,
      sshBatchMode: true,
      maxSessions: 8,
      maxSessionsPerHost: 4,
      idleTimeoutMs: 0,
      processFactory(input) {
        captured = input;
        return new NoopProcess();
      }
    });

    manager.create({
      hostId: "oci-codex-1",
      cwd: "/home/opc/projects",
      name: "test",
      size: { cols: 120, rows: 32 },
      actor: "test"
    }, () => undefined);

    assert.equal(captured?.host.ssh?.identityKeyId, "oci-key-2026-01-02");
    assert.equal(captured?.host.ssh?.resolvedIdentityKeyPath, path.join(repoRoot, ".local/ssh-keys/oci-key-2026-01-02.key"));
    assert.equal(captured?.cwd, "/home/opc/projects");
    assert.equal(manager.hasActiveSessionsForHost("oci-codex-1"), true);
    manager.close();
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("mock hosts are hidden by default, opt-in for development, and preserved when saving hosts", async () => {
  const repoRoot = await makeTempRepo();
  try {
    const sshKeys = SshKeyRegistry.load("./config/ssh-keys.local.json", repoRoot);
    const hosts = HostRegistry.loadWithOptions("./config/hosts.local.json", repoRoot, {
      enableAppServer: false,
      enableMockHost: false,
      sshKeyRegistry: sshKeys
    });

    assert.equal(hosts.list().some((host) => host.id === "mock-local"), false);
    assert.throws(() => hosts.getEnabled("mock-local"), /Host is disabled: mock-local/);

    hosts.patch("oci-codex-1", { label: "Updated OCI Codex Host" });
    const saved = JSON.parse(fs.readFileSync(path.join(repoRoot, "config/hosts.local.json"), "utf8")) as { hosts: Array<{ id?: string }> };
    assert.equal(saved.hosts.some((host) => host.id === "mock-local"), true);

    const developmentHosts = HostRegistry.loadWithOptions("./config/hosts.local.json", repoRoot, {
      enableAppServer: false,
      enableMockHost: true,
      sshKeyRegistry: sshKeys
    });
    assert.equal(developmentHosts.list().some((host) => host.id === "mock-local"), true);
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

class NoopProcess implements TerminalProcess {
  write(_data: string): void {}
  resize(_cols: number, _rows: number): void {}
  dispose(): void {}
  kill(): void {}
  onData(_callback: (data: string) => void): void {}
  onExit(_callback: (exit: TerminalExit) => void): void {}
}

async function makeTempRepo(options: { includeKey?: boolean } = {}): Promise<string> {
  const includeKey = options.includeKey ?? true;
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "codex-mux-key-registry-test-"));
  fs.mkdirSync(path.join(repoRoot, "config"), { recursive: true });
  fs.mkdirSync(path.join(repoRoot, ".local/ssh-keys"), { recursive: true, mode: 0o700 });

  const keyPath = path.join(repoRoot, ".local/ssh-keys/oci-key-2026-01-02.key");
  if (includeKey) {
    await writeFile(keyPath, fakePrivateKeyText(), { mode: 0o600 });
  }

  fs.writeFileSync(path.join(repoRoot, "config/ssh-keys.local.json"), `${JSON.stringify({
    keys: includeKey
      ? [{
          id: "oci-key-2026-01-02",
          label: "OCI key 2026-01-02",
          path: path.join(repoRoot, ".local/ssh-keys/oci-key-2026-01-02.key"),
          enabled: true,
          createdAt: "2026-01-02T00:00:00.000Z",
          fingerprint: null,
          managed: true
        }]
      : []
  }, null, 2)}\n`, { mode: 0o600 });

  writeHosts(repoRoot, [{
    id: "mock-local",
    label: "Mock Local",
    adapter: "mock",
    enabled: true,
    defaultCwd: "/tmp",
    allowedCwds: ["/tmp"],
    codexCommand: "codex"
  }, {
    id: "oci-codex-1",
    label: "OCI Codex Host",
    adapter: "ssh-tmux-codex",
    enabled: true,
    ssh: {
      host: "203.0.113.10",
      port: 22,
      user: "opc",
      identityKeyId: "oci-key-2026-01-02"
    },
    defaultCwd: "/home/opc",
    allowedCwds: ["/home/opc", "/home/opc/projects"],
    codexCommand: "codex"
  }]);

  return repoRoot;
}

function fakePrivateKeyText(): string {
  return `-----${["BEGIN", "OPENSSH PRIVATE KEY"].join(" ")}-----\nnot-a-real-test-key\n-----${["END", "OPENSSH PRIVATE KEY"].join(" ")}-----\n`;
}

function writeHosts(repoRoot: string, hosts: unknown[]): void {
  fs.writeFileSync(path.join(repoRoot, "config/hosts.local.json"), `${JSON.stringify({ hosts }, null, 2)}\n`, { mode: 0o600 });
}
