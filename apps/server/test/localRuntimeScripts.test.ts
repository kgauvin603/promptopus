import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const runtime = await import("../../../scripts/lib/local-runtime.mjs");

test("local runtime detects the Promptopus repo root from a child directory", async () => {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "promptopus-root-test-"));
  try {
    await writeFile(path.join(repoRoot, "package.json"), JSON.stringify({ name: "promptopus" }));
    const child = path.join(repoRoot, "apps", "server");
    await mkdir(child, { recursive: true });
    assert.equal(runtime.findStrictRepoRoot(child), repoRoot);
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("local stop cleans stale runtime files without deleting persistent state", async () => {
  const repoRoot = await createLocalRuntimeFixture("codex-mux-stop-preserve-test-");
  try {
    const paths = runtime.ensureRuntimeDirs(repoRoot);
    await writeFile(paths.pidFile, "999999\n");
    await writeFile(paths.urlFile, "http://127.0.0.1:4321\n");
    await writeFile(paths.startedAtFile, "2026-06-18T00:00:00.000Z\n");

    await runtime.stopLocal(repoRoot, { log() {}, portInspector: () => unoccupiedPort() });

    assert.equal(fs.existsSync(paths.pidFile), false);
    assert.equal(fs.existsSync(path.join(repoRoot, ".env.local")), true);
    assert.equal(fs.existsSync(path.join(repoRoot, "config", "hosts.local.json")), true);
    assert.equal(fs.existsSync(path.join(repoRoot, "config", "ssh-keys.local.json")), true);
    assert.equal(fs.existsSync(path.join(repoRoot, ".local", "ssh-keys", "fixture.key")), true);
    assert.equal(fs.existsSync(path.join(repoRoot, ".local", "state")), true);
    assert.equal(fs.existsSync(path.join(repoRoot, ".local", "audit")), true);
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("local start recognizes an existing healthy codex-mux listener", async () => {
  const repoRoot = await createLocalRuntimeFixture("codex-mux-start-existing-test-");
  try {
    const paths = runtime.ensureRuntimeDirs(repoRoot);
    const result = await runtime.startLocal(repoRoot, {
      log() {},
      portInspector: () => ({
        occupied: true,
        pid: 4242,
        command: `${process.execPath} ${paths.serverEntry}`,
        safeCodexMux: true
      }),
      fetchImpl: async (url: string) => {
        assert.equal(url, "http://127.0.0.1:4321/healthz");
        return responseJson({ ok: true, app: "codex-mux" });
      }
    });

    assert.equal(result.status, "already-running");
    assert.equal(result.pid, 4242);
    assert.equal(fs.readFileSync(paths.pidFile, "utf8").trim(), "4242");
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("local start fails clearly when the port is occupied by an unsafe listener", async () => {
  const repoRoot = await createLocalRuntimeFixture("codex-mux-start-eaddrinuse-test-");
  try {
    await assert.rejects(
      runtime.startLocal(repoRoot, {
        log() {},
        portInspector: () => ({
          occupied: true,
          pid: 5151,
          command: "node unrelated-server.js",
          safeCodexMux: false
        })
      }),
      /Port 4321 is already in use[\s\S]*local:start cannot safely start a second backend/
    );
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("local restart fails clearly instead of claiming success when the port remains occupied", async () => {
  const repoRoot = await createLocalRuntimeFixture("codex-mux-restart-eaddrinuse-test-");
  try {
    await assert.rejects(
      runtime.restartLocal(repoRoot, {
        log() {},
        portInspector: () => ({
          occupied: true,
          pid: 6161,
          command: "node unrelated-server.js",
          safeCodexMux: false
        })
      }),
      /local:restart failed because the configured port is still occupied/
    );
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("wrapper content and status output do not expose owner token or private key material", async () => {
  const repoRoot = await createLocalRuntimeFixture("codex-mux-wrapper-redaction-test-");
  try {
    const token = "<test-owner-token>";
    const privateKeyMarker = "PRIVATE KEY";
    const wrapper = runtime.buildWrapperContent(repoRoot, "local:start");
    const statusText = runtime.formatLocalStatus(runtime.collectLocalStatus(repoRoot));

    assert.equal(wrapper.includes(token), false);
    assert.equal(wrapper.includes(privateKeyMarker), false);
    assert.equal(statusText.includes(token), false);
    assert.equal(statusText.includes(privateKeyMarker), false);
    assert.match(wrapper, new RegExp(`cd '${escapeRegExp(repoRoot)}'`));
    assert.match(statusText, /configured hosts: 1/);
    assert.match(statusText, /registered SSH keys: 1/);
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("preservation list includes local config, keys, state, audit, and env", () => {
  assert.deepEqual(new Set(runtime.PRESERVED_STATE_PATHS), new Set([
    ".env.local",
    "config/hosts.local.json",
    "config/ssh-keys.local.json",
    ".local/ssh-keys",
    ".local/state",
    ".local/audit"
  ]));
});

test("doctor reports local tmux install guidance", () => {
  const doctorSource = fs.readFileSync(fileURLToPath(new URL("../../../scripts/doctor.mjs", import.meta.url)), "utf8");
  assert.match(doctorSource, /brew install tmux/);
  assert.match(doctorSource, /BLOCKING for local project sessions/);
  assert.match(doctorSource, /CODEX_MUX_LOCAL_PATH_EXTRA/);
  assert.match(doctorSource, /\/opt\/homebrew\/bin searched/);
});

test("save-stop requests the save-close endpoint before stopping", async () => {
  const repoRoot = await createLocalRuntimeFixture("codex-mux-save-stop-test-");
  try {
    const paths = runtime.ensureRuntimeDirs(repoRoot);
    await writeFile(paths.pidFile, `${process.pid}\n`);
    await writeFile(paths.urlFile, "http://127.0.0.1:4321\n");
    const calls: string[] = [];
    let stopped = false;

    await runtime.saveStopLocal(repoRoot, {
      log() {},
      saveTimeoutMs: 100,
      stopImpl: async () => {
        stopped = true;
        return { status: "stopped" };
      },
      fetchImpl: async (url: string, init: { headers?: Record<string, string> } = {}) => {
        calls.push(url);
        assert.equal(init.headers?.Authorization, "Bearer <test-owner-token>");
        if (url.endsWith("/api/sessions/save-close-active")) {
          return responseJson({ ok: true, requested: ["session-1"], skipped: [] });
        }
        return responseJson({ sessions: [{ id: "session-1", status: "exited" }] });
      }
    });

    assert.equal(stopped, true);
    assert.deepEqual(calls, [
      "http://127.0.0.1:4321/api/sessions/save-close-active",
      "http://127.0.0.1:4321/api/sessions"
    ]);
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

async function createLocalRuntimeFixture(prefix: string): Promise<string> {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), prefix));
  await mkdir(path.join(repoRoot, "config"), { recursive: true });
  await mkdir(path.join(repoRoot, ".local", "ssh-keys"), { recursive: true });
  await mkdir(path.join(repoRoot, ".local", "state"), { recursive: true });
  await mkdir(path.join(repoRoot, ".local", "audit"), { recursive: true });
  await writeFile(path.join(repoRoot, "package.json"), JSON.stringify({ name: "codex-mux" }));
  await writeFile(path.join(repoRoot, ".env.local"), [
    "CODEX_MUX_HOST=127.0.0.1",
    "CODEX_MUX_PORT=4321",
    "CODEX_MUX_OWNER_TOKEN=<test-owner-token>",
    ""
  ].join("\n"));
  await writeFile(path.join(repoRoot, "config", "hosts.local.json"), JSON.stringify({
    hosts: [{ id: "mock-local", label: "Mock", adapter: "mock", enabled: true, defaultCwd: "/tmp", allowedCwds: ["/tmp"] }]
  }));
  await writeFile(path.join(repoRoot, "config", "ssh-keys.local.json"), JSON.stringify({
    keys: [{ id: "fixture", label: "Fixture", path: ".local/ssh-keys/fixture.key", enabled: true, createdAt: "2026-06-18T00:00:00.000Z", managed: true }]
  }));
  await writeFile(path.join(repoRoot, ".local", "ssh-keys", "fixture.key"), fakePrivateKeyText());
  return repoRoot;
}

function fakePrivateKeyText(): string {
  return `-----${["BEGIN", "OPENSSH PRIVATE KEY"].join(" ")}-----\nPRIVATE KEY\n-----${["END", "OPENSSH PRIVATE KEY"].join(" ")}-----\n`;
}

function responseJson(value: unknown) {
  return {
    ok: true,
    status: 200,
    async json() {
      return value;
    }
  };
}

function unoccupiedPort() {
  return {
    occupied: false,
    pid: null,
    command: "",
    safeCodexMux: false
  };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
