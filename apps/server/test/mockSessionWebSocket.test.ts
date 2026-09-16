import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { WebSocket } from "ws";
import { PROTOCOL_VERSION, type ServerToClientMessage } from "@promptopus/shared/protocol";
import { buildApp } from "../src/app.js";
import type { AppEnv } from "../src/config/env.js";

test("mock session runs through the terminal WebSocket", async () => {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "codex-mux-server-test-"));
  const token = "test-owner-token-1234567890";
  const hostsFile = "hosts.local.json";
  const publicOrigin = "http://127.0.0.1:5173";

  await writeFile(path.join(repoRoot, hostsFile), JSON.stringify({
    hosts: [
      {
        id: "mock-local",
        label: "Mock Local",
        sshAlias: "mock",
        defaultCwd: "/tmp",
        allowedCwds: ["/tmp"],
        codexCommand: "codex",
        enabled: true,
        adapter: "mock"
      }
    ]
  }));

  const env: AppEnv = {
    NODE_ENV: "test",
    CODEX_MUX_HOST: "127.0.0.1",
    CODEX_MUX_PORT: 0,
    CODEX_MUX_PUBLIC_ORIGIN: publicOrigin,
    CODEX_MUX_OWNER_TOKEN: token,
    CODEX_MUX_HOSTS_FILE: hostsFile,
    CODEX_MUX_AUDIT_LOG: "audit/audit.jsonl",
    CODEX_MUX_DB_FILE: ".local/state/codex-mux.sqlite",
    CODEX_MUX_SSH_BATCH_MODE: "true",
    CODEX_MUX_ALLOW_NON_LOOPBACK: "false",
    CODEX_MUX_ENABLE_APP_SERVER: "false",
    CODEX_MUX_ENABLE_MOCK_HOST: "true",
    CODEX_MUX_MAX_SESSIONS: 8,
    CODEX_MUX_MAX_SESSIONS_PER_HOST: 4,
    CODEX_MUX_IDLE_TIMEOUT_MS: 0,
    CODEX_MUX_MAX_INPUT_BYTES: 16_384,
    sshBatchMode: true,
    allowNonLoopbackBind: false,
    enableAppServer: false,
    enableMockHost: true,
    repoRoot
  };

  const app = await buildApp(env);

  try {
    await app.listen({ host: env.CODEX_MUX_HOST, port: 0 });
    const address = app.server.address();
    assert.equal(typeof address, "object");
    assert.ok(address);

    const unauthorizedDiagnostics = await fetch(`http://127.0.0.1:${address.port}/api/hosts/mock-local/test`);
    assert.equal(unauthorizedDiagnostics.status, 401);

    const diagnostics = await fetch(`http://127.0.0.1:${address.port}/api/hosts/mock-local/test`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    assert.equal(diagnostics.status, 200);
    const diagnosticsBody = await diagnostics.json() as {
      ok: boolean;
      hostId: string;
      adapter: string;
      checks: Array<{ name: string; ok: boolean; message: string }>;
    };
    assert.equal(diagnosticsBody.ok, true);
    assert.equal(diagnosticsBody.hostId, "mock-local");
    assert.equal(diagnosticsBody.adapter, "mock");
    assert.equal(diagnosticsBody.checks.some((check) => check.name === "ssh-connect" && check.message.includes("SSH checks skipped")), true);

    const ws = new WebSocket(`ws://127.0.0.1:${address.port}/ws/terminal`, ["codex-mux", ownerTokenSubprotocol(token)], {
      headers: { Origin: "http://127.0.0.1:5174" }
    });
    const messages = collectMessages(ws);

    await waitForOpen(ws);
    const hello = await messages.waitFor((message) => message.type === "hello");
    assert.equal(hello.protocolVersion, PROTOCOL_VERSION);
    assert.deepEqual(hello.hosts.map((host) => host.id), ["mock-local"]);

    ws.send(JSON.stringify({
      type: "createSession",
      requestId: "create-1",
      hostId: "mock-local",
      cwd: "/tmp",
      name: "Mock Smoke",
      size: { cols: 80, rows: 24 }
    }));

    const created = await messages.waitFor((message) => message.type === "sessionCreated" && message.requestId === "create-1");
    assert.equal(created.session.adapter, "mock");
    assert.equal(created.session.status, "connected");
    const sessionId = created.session.id;

    const banner = await messages.waitFor((message) => message.type === "output" && message.sessionId === sessionId && message.data.includes("Mock Codex session ready"));
    assert.match(banner.data, /Mock Codex session ready/);

    ws.send(JSON.stringify({ type: "input", sessionId, data: "hello mock\r" }));
    const echo = await messages.waitFor((message) => message.type === "output" && message.sessionId === sessionId && message.data.includes("hello mock"));
    assert.match(echo.data, /hello mock/);

    ws.send(JSON.stringify({ type: "resize", sessionId, size: { cols: 100, rows: 30 } }));
    await assert.rejects(
      messages.waitFor((message) => message.type === "output" && message.sessionId === sessionId && message.data.includes("resized to"), 100),
      /Timed out/
    );

    ws.send(JSON.stringify({ type: "resize", sessionId, size: { cols: 0, rows: 0 } }));
    await assert.rejects(
      messages.waitFor((message) => message.type === "error" && message.message === "valid terminal size is required", 100),
      /Timed out/
    );

    ws.send(JSON.stringify({ type: "resize", sessionId: "missing-session", size: { cols: 100, rows: 30 } }));
    const unknownResize = await messages.waitFor((message) => message.type === "error" && message.message.includes("Unknown session id: missing-session"));
    assert.equal(unknownResize.code, "bad_request");

    ws.send(JSON.stringify({ type: "ping", requestId: "after-resize" }));
    const pong = await messages.waitFor((message) => message.type === "pong" && message.requestId === "after-resize");
    assert.equal(pong.type, "pong");

    ws.send(JSON.stringify({ type: "terminateSession", requestId: "terminate-1", sessionId }));
    const closed = await messages.waitFor((message) => message.type === "sessionClosed" && message.sessionId === sessionId);
    assert.equal(closed.exitCode, 0);

    const exited = await messages.waitFor((message) => message.type === "sessionUpdated" && message.session.id === sessionId && message.session.status === "exited");
    assert.equal(exited.session.exitCode, 0);

    ws.close();
  } finally {
    await app.close();
    await rm(repoRoot, { recursive: true, force: true });
  }
});

function collectMessages(ws: WebSocket) {
  const queue: ServerToClientMessage[] = [];
  const waiters = new Set<{
    predicate: (message: ServerToClientMessage) => boolean;
    resolve: (message: ServerToClientMessage) => void;
    reject: (error: Error) => void;
    timeout: NodeJS.Timeout;
  }>();

  ws.on("message", (raw) => {
    const message = JSON.parse(raw.toString()) as ServerToClientMessage;
    for (const waiter of waiters) {
      if (waiter.predicate(message)) {
        clearTimeout(waiter.timeout);
        waiters.delete(waiter);
        waiter.resolve(message);
        return;
      }
    }
    queue.push(message);
  });

  ws.on("close", () => {
    for (const waiter of waiters) {
      clearTimeout(waiter.timeout);
      waiter.reject(new Error("WebSocket closed before expected message arrived"));
    }
    waiters.clear();
  });

  return {
    waitFor(predicate: (message: ServerToClientMessage) => boolean, timeoutMs = 2_000): Promise<ServerToClientMessage> {
      const existingIndex = queue.findIndex(predicate);
      if (existingIndex >= 0) {
        const message = queue.splice(existingIndex, 1)[0];
        assert.ok(message);
        return Promise.resolve(message);
      }

      return new Promise((resolve, reject) => {
        const waiter = {
          predicate,
          resolve,
          reject,
          timeout: setTimeout(() => {
            waiters.delete(waiter);
            reject(new Error("Timed out waiting for WebSocket message"));
          }, timeoutMs)
        };
        waiters.add(waiter);
      });
    }
  };
}

function ownerTokenSubprotocol(token: string): string {
  return `codex-mux-token.${Buffer.from(token, "utf8").toString("base64url")}`;
}

function waitForOpen(ws: WebSocket): Promise<void> {
  if (ws.readyState === WebSocket.OPEN) return Promise.resolve();

  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error("Timed out waiting for WebSocket open"));
    }, 2_000);
    const cleanup = () => {
      clearTimeout(timeout);
      ws.off("open", handleOpen);
      ws.off("error", handleError);
    };
    const handleOpen = () => {
      cleanup();
      resolve();
    };
    const handleError = (error: Error) => {
      cleanup();
      reject(error);
    };
    ws.once("open", handleOpen);
    ws.once("error", handleError);
  });
}
