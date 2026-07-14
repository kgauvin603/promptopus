import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { OwnerTokenAuth, redactedRequestPath } from "../src/auth/ownerToken.js";
import { assertAllowedBindHost, loadEnv } from "../src/config/env.js";
import { AuditLog } from "../src/db/auditLog.js";
import { SessionStore } from "../src/db/sessionStore.js";
import { authorizeUpgrade, isAllowedBrowserOrigin, parseClientMessage, type TerminalSocketOptions } from "../src/ws/terminalSocket.js";

test("websocket auth accepts encoded owner token subprotocol without putting token in the URL", () => {
  const token = "test-owner-token-1234567890";
  const auth = new OwnerTokenAuth(token);
  const request = fakeUpgrade({
    origin: "http://127.0.0.1:5173",
    "sec-websocket-protocol": `codex-mux, ${ownerTokenSubprotocol(token)}`
  });

  assert.equal(auth.isAuthorizedUpgrade(request, null), true);
  assert.equal(auth.isAuthorizedUpgrade(fakeUpgrade({ "sec-websocket-protocol": ownerTokenSubprotocol("wrong-token") }), null), false);
});

test("auth failure audit paths omit query strings", () => {
  assert.equal(redactedRequestPath("/api/hosts?token=secret&cwd=/tmp"), "/api/hosts");
  assert.equal(redactedRequestPath("not a url %"), "/");
});

test("websocket upgrade requires both an allowed browser origin and valid owner token", () => {
  const token = "test-owner-token-1234567890";
  const auth = new OwnerTokenAuth(token);
  const options: TerminalSocketOptions = {
    auth,
    sessionManager: {} as TerminalSocketOptions["sessionManager"],
    publicOrigin: "http://127.0.0.1:5173",
    maxInputBytes: 16_384
  };

  assert.equal(authorizeUpgrade(options, fakeUpgrade({
    origin: "https://example.invalid",
    "sec-websocket-protocol": ownerTokenSubprotocol(token)
  })), false);
  assert.equal(authorizeUpgrade(options, fakeUpgrade({
    origin: "http://127.0.0.1:5173",
    "sec-websocket-protocol": ownerTokenSubprotocol("wrong-token")
  })), false);
  assert.equal(authorizeUpgrade(options, fakeUpgrade({
    origin: "http://127.0.0.1:5173",
    "sec-websocket-protocol": ownerTokenSubprotocol(token)
  })), true);

  assert.equal(isAllowedBrowserOrigin("http://localhost:5174", "http://127.0.0.1:5173"), true);
  assert.equal(isAllowedBrowserOrigin("https://example.invalid", "http://127.0.0.1:5173"), false);
});

test("non-loopback backend bind requires an explicit operator override", () => {
  assert.doesNotThrow(() => assertAllowedBindHost("127.0.0.1", false));
  assert.doesNotThrow(() => assertAllowedBindHost("localhost", false));
  assert.doesNotThrow(() => assertAllowedBindHost("::1", false));
  assert.throws(() => assertAllowedBindHost("0.0.0.0", false), /Refusing to bind/);
  assert.doesNotThrow(() => assertAllowedBindHost("0.0.0.0", true));
});

test("max live session env defaults to six, supports overrides, and rejects invalid values", async () => {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "codex-mux-env-test-"));

  try {
    assert.equal(withCleanEnv(repoRoot, {}, () => loadEnv().CODEX_MUX_MAX_LIVE_SESSIONS), 6);
    assert.equal(withCleanEnv(repoRoot, { CODEX_MUX_MAX_LIVE_SESSIONS: "3" }, () => loadEnv().CODEX_MUX_MAX_LIVE_SESSIONS), 3);
    assert.throws(
      () => withCleanEnv(repoRoot, { CODEX_MUX_MAX_LIVE_SESSIONS: "13" }, () => loadEnv()),
      /CODEX_MUX_MAX_LIVE_SESSIONS/
    );
    assert.throws(
      () => withCleanEnv(repoRoot, { CODEX_MUX_MAX_LIVE_SESSIONS: "not-a-number" }, () => loadEnv()),
      /CODEX_MUX_MAX_LIVE_SESSIONS/
    );
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("prompt paste env defaults are bounded and support overrides", async () => {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "codex-mux-prompt-env-test-"));

  try {
    const defaults = withCleanEnv(repoRoot, {}, () => loadEnv());
    assert.equal(defaults.CODEX_MUX_MAX_PROMPT_PASTE_BYTES, 200 * 1024);
    assert.equal(defaults.CODEX_MUX_PROMPT_PASTE_CHUNK_BYTES, 4096);
    assert.equal(defaults.CODEX_MUX_PROMPT_PASTE_CHUNK_DELAY_MS, 10);
    const overridden = withCleanEnv(repoRoot, {
      CODEX_MUX_MAX_PROMPT_PASTE_BYTES: "65536",
      CODEX_MUX_PROMPT_PASTE_CHUNK_BYTES: "1024",
      CODEX_MUX_PROMPT_PASTE_CHUNK_DELAY_MS: "0"
    }, () => loadEnv());
    assert.equal(overridden.CODEX_MUX_MAX_PROMPT_PASTE_BYTES, 65536);
    assert.equal(overridden.CODEX_MUX_PROMPT_PASTE_CHUNK_BYTES, 1024);
    assert.equal(overridden.CODEX_MUX_PROMPT_PASTE_CHUNK_DELAY_MS, 0);
    assert.throws(
      () => withCleanEnv(repoRoot, { CODEX_MUX_MAX_PROMPT_PASTE_BYTES: "1048577" }, () => loadEnv()),
      /CODEX_MUX_MAX_PROMPT_PASTE_BYTES/
    );
    assert.throws(
      () => withCleanEnv(repoRoot, { CODEX_MUX_PROMPT_PASTE_CHUNK_BYTES: "128" }, () => loadEnv()),
      /CODEX_MUX_PROMPT_PASTE_CHUNK_BYTES/
    );
    assert.throws(
      () => withCleanEnv(repoRoot, { CODEX_MUX_PROMPT_PASTE_CHUNK_DELAY_MS: "101" }, () => loadEnv()),
      /CODEX_MUX_PROMPT_PASTE_CHUNK_DELAY_MS/
    );
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("Codex TUI env defaults disable animations and pet with validated opt-back", async () => {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "codex-mux-tui-env-test-"));

  try {
    const defaults = withCleanEnv(repoRoot, {}, () => loadEnv());
    assert.equal(defaults.CODEX_MUX_CODEX_TUI_ANIMATIONS, "false");
    assert.equal(defaults.CODEX_MUX_CODEX_TUI_PET, "disabled");

    const inherited = withCleanEnv(repoRoot, {
      CODEX_MUX_CODEX_TUI_ANIMATIONS: "inherit",
      CODEX_MUX_CODEX_TUI_PET: "inherit"
    }, () => loadEnv());
    assert.equal(inherited.CODEX_MUX_CODEX_TUI_ANIMATIONS, "inherit");
    assert.equal(inherited.CODEX_MUX_CODEX_TUI_PET, "inherit");

    const custom = withCleanEnv(repoRoot, {
      CODEX_MUX_CODEX_TUI_ANIMATIONS: "true",
      CODEX_MUX_CODEX_TUI_PET: "classic-pet"
    }, () => loadEnv());
    assert.equal(custom.CODEX_MUX_CODEX_TUI_ANIMATIONS, "true");
    assert.equal(custom.CODEX_MUX_CODEX_TUI_PET, "classic-pet");

    assert.throws(
      () => withCleanEnv(repoRoot, { CODEX_MUX_CODEX_TUI_ANIMATIONS: "maybe" }, () => loadEnv()),
      /CODEX_MUX_CODEX_TUI_ANIMATIONS/
    );
    assert.throws(
      () => withCleanEnv(repoRoot, { CODEX_MUX_CODEX_TUI_PET: "bad pet" }, () => loadEnv()),
      /CODEX_MUX_CODEX_TUI_PET/
    );
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("terminal socket keeps create and attach size validation strict while ignoring invalid resize", () => {
  const limits = { maxInputBytes: 16_384 };

  assert.throws(() => parseClientMessage(JSON.stringify({
    type: "createSession",
    requestId: "create-1",
    hostId: "mock-local",
    cwd: "/tmp",
    size: { cols: 0, rows: 0 }
  }), limits), /valid terminal size is required/);

  assert.throws(() => parseClientMessage(JSON.stringify({
    type: "attachSession",
    requestId: "attach-1",
    sessionId: "session-1",
    size: { cols: 120, rows: 0 }
  }), limits), /valid terminal size is required/);

  const invalidResize = parseClientMessage(JSON.stringify({
    type: "resize",
    sessionId: "session-1",
    size: { cols: 0, rows: 0 }
  }), limits);

  assert.deepEqual(invalidResize, {
    type: "invalidResize",
    sessionId: "session-1",
    reason: "valid terminal size is required"
  });

  assert.deepEqual(parseClientMessage(JSON.stringify({
    type: "createSession",
    requestId: "create-2",
    hostId: "mock-local",
    cwd: "/tmp",
    size: { cols: 120, rows: 32 },
    skipPreflight: true
  }), limits), {
    type: "createSession",
    requestId: "create-2",
    hostId: "mock-local",
    cwd: "/tmp",
    size: { cols: 120, rows: 32 },
    skipPreflight: true
  });

  assert.throws(() => parseClientMessage(JSON.stringify({
    type: "createSession",
    requestId: "create-3",
    hostId: "mock-local",
    cwd: "/tmp",
    size: { cols: 120, rows: 32 },
    skipPreflight: "true"
  }), limits), /skipPreflight must be a boolean/);

  assert.deepEqual(parseClientMessage(JSON.stringify({
    type: "clearFailedSessions",
    requestId: "clear-1"
  }), limits), {
    type: "clearFailedSessions",
    requestId: "clear-1"
  });
});

test("terminal socket validates sendPrompt protocol shape and size", () => {
  const limits = { maxInputBytes: 16_384, maxPromptPasteBytes: 8 };

  assert.deepEqual(parseClientMessage(JSON.stringify({
    type: "sendPrompt",
    requestId: "prompt-1",
    sessionId: "session-1",
    data: "hello",
    pressEnter: true,
    bracketedPaste: true
  }), limits), {
    type: "sendPrompt",
    requestId: "prompt-1",
    sessionId: "session-1",
    data: "hello",
    pressEnter: true,
    bracketedPaste: true
  });

  assert.throws(() => parseClientMessage(JSON.stringify({
    type: "sendPrompt",
    requestId: "prompt-2",
    sessionId: "session-1",
    data: "hello",
    pressEnter: "true",
    bracketedPaste: true
  }), limits), /pressEnter must be a boolean/);
  assert.throws(() => parseClientMessage(JSON.stringify({
    type: "sendPrompt",
    requestId: "prompt-3",
    sessionId: "session-1",
    data: "123456789",
    pressEnter: true,
    bracketedPaste: true
  }), limits), /prompt data exceeds 8 bytes/);
});

test("audit log and sqlite state files are private to the local user", async () => {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "codex-mux-permissions-test-"));

  try {
    const store = new SessionStore("./.local/state/codex-mux.sqlite", repoRoot);
    const auditLog = new AuditLog("./.local/audit/audit.jsonl", repoRoot, store);
    auditLog.write({
      type: "session.created",
      actor: "test",
      sessionId: "session-1",
      hostId: "devbox",
      cwd: "/home/you/projects/app",
      adapter: "ssh-tmux-codex",
      result: "success"
    });

    assert.equal((await stat(path.join(repoRoot, ".local"))).mode & 0o777, 0o700);
    assert.equal((await stat(path.join(repoRoot, ".local", "state"))).mode & 0o777, 0o700);
    assert.equal((await stat(path.join(repoRoot, ".local", "audit"))).mode & 0o777, 0o700);
    assert.equal((await stat(path.join(repoRoot, ".local", "audit", "audit.jsonl"))).mode & 0o777, 0o600);
    assert.equal((await stat(path.join(repoRoot, ".local", "state", "codex-mux.sqlite"))).mode & 0o777, 0o600);

    for (const suffix of ["-wal", "-shm"]) {
      const filePath = path.join(repoRoot, ".local", "state", `codex-mux.sqlite${suffix}`);
      if (fs.existsSync(filePath)) assert.equal((await stat(filePath)).mode & 0o777, 0o600);
    }

    store.close();
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

function ownerTokenSubprotocol(token: string): string {
  return `codex-mux-token.${Buffer.from(token, "utf8").toString("base64url")}`;
}

function withCleanEnv<T>(repoRoot: string, overrides: NodeJS.ProcessEnv, callback: () => T): T {
  const keys = [
    "CODEX_MUX_REPO_ROOT",
    "INIT_CWD",
    "CODEX_MUX_OWNER_TOKEN",
    "CODEX_MUX_HOST",
    "CODEX_MUX_PORT",
    "CODEX_MUX_PUBLIC_ORIGIN",
    "CODEX_MUX_ALLOW_NON_LOOPBACK",
    "CODEX_MUX_MAX_LIVE_SESSIONS",
    "CODEX_MUX_MAX_PROMPT_PASTE_BYTES",
    "CODEX_MUX_PROMPT_PASTE_CHUNK_BYTES",
    "CODEX_MUX_PROMPT_PASTE_CHUNK_DELAY_MS",
    "CODEX_MUX_CODEX_TUI_ANIMATIONS",
    "CODEX_MUX_CODEX_TUI_PET"
  ];
  const saved = new Map(keys.map((key) => [key, process.env[key]]));

  for (const key of keys) delete process.env[key];
  process.env.CODEX_MUX_REPO_ROOT = repoRoot;
  process.env.CODEX_MUX_OWNER_TOKEN = "test-owner-token-1234567890";
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }

  try {
    return callback();
  } finally {
    for (const key of keys) {
      const value = saved.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function fakeUpgrade(headers: IncomingMessage["headers"], url = "/ws/terminal"): IncomingMessage {
  return { headers, url } as IncomingMessage;
}
