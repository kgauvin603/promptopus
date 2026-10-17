import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:net";
import test from "node:test";
import WebSocket, { WebSocketServer } from "ws";
import { startDirectForwardedTelemetry, startForwardedAppServerTelemetry, startLocalAppServerTelemetry, stopLocalAppServerTelemetry } from "../src/telemetry/LocalAppServerTelemetry.js";
import type { StructuredProcessEvent } from "../src/sessions/TerminalProcess.js";

test("collector initializes once, maps exact TUI thread, and routes only that thread", async () => {
  const port = await new Promise<number>((resolve) => {
    const probe = createServer();
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      probe.close(() => resolve(typeof address === "object" && address ? address.port : 0));
    });
  });
  const server = new WebSocketServer({ host: "127.0.0.1", port });
  const events: StructuredProcessEvent[] = [];
  const collectorRequests: string[] = [];
  server.on("connection", (socket) => {
    let collector = false;
    socket.on("message", (raw) => {
      const request = JSON.parse(String(raw)) as { id?: number; method: string; params?: { clientInfo?: { name?: string } } };
      if (request.method === "initialize") {
        collector = request.params?.clientInfo?.name === "promptopus";
        if (collector) collectorRequests.push("initialize");
        socket.send(JSON.stringify({ id: request.id, result: { userAgent: "mock" } }));
      } else if (request.method === "initialized") { if (collector) collectorRequests.push("initialized"); }
      else if (request.method === "thread/resume") {
        collectorRequests.push("thread/resume");
        socket.send(JSON.stringify({ id: request.id, result: { thread: { id: "thread-1" } } }));
      } else if (request.method === "thread/start") {
        socket.send(JSON.stringify({ id: request.id, result: { thread: { id: "thread-1" } } }));
        socket.send(JSON.stringify({ method: "thread/started", params: { thread: { id: "thread-1" } } }));
      } else if (request.method === "turn/start") {
        socket.send(JSON.stringify({ id: request.id, result: { turn: { id: "turn-1" } } }));
        socket.send(JSON.stringify({ method: "thread/tokenUsage/updated", params: { threadId: "other-thread", turnId: "turn-1", tokenUsage: { last: { totalTokens: 999 }, modelContextWindow: 1000 } } }));
        socket.send(JSON.stringify({ method: "thread/tokenUsage/updated", params: { threadId: "thread-1", turnId: "turn-1", tokenUsage: { last: { totalTokens: 120 }, modelContextWindow: 1000 } } }));
        socket.send(JSON.stringify({ method: "turn/completed", params: { threadId: "thread-1", turn: { id: "turn-1", status: "completed" } } }));
      }
    });
  });
  const sessionId = "session-test-123";
  let tui: WebSocket | undefined;
  try {
    const telemetry = await startForwardedAppServerTelemetry({ sessionId, cwd: "/tmp", onEvent: (event) => events.push(event), onState: () => {} }, port);
    tui = new WebSocket(telemetry.endpoint);
    await new Promise<void>((resolve) => tui?.once("open", () => resolve()));
    tui.send(JSON.stringify({ id: 10, method: "initialize", params: { clientInfo: { name: "test", version: "1" } } }));
    tui.send(JSON.stringify({ method: "initialized" }));
    tui.send(JSON.stringify({ id: 11, method: "thread/start", params: {} }));
    await waitFor(() => events.some((event) => event.method === "promptopus/telemetry/mapped"));
    tui.send(JSON.stringify({ id: 12, method: "turn/start", params: { threadId: "thread-1", input: [] } }));
    await waitFor(() => events.some((event) => event.method === "turn/completed"));
    await waitFor(() => collectorRequests.includes("thread/resume"));
    assert.deepEqual(collectorRequests.slice(-3), ["initialize", "initialized", "thread/resume"]);
    assert.equal(collectorRequests.filter((method) => method === "initialize").length, 1);
    assert.equal(events.some((event) => event.method === "promptopus/turn/submitted"), true);
    assert.equal(events.filter((event) => event.method === "thread/tokenUsage/updated").length, 1);
  } finally {
    tui?.close();
    stopLocalAppServerTelemetry(sessionId);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail("timed out waiting for telemetry event");
}

test("local managed session launches a loopback App Server and cleans it up", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "promptopus-appserver-test-"));
  const executable = path.join(dir, "codex");
  fs.writeFileSync(executable, "#!/bin/sh\nexec node \"$(dirname \"$0\")/server.mjs\" \"$@\"\n", { mode: 0o700 });
  fs.writeFileSync(path.join(dir, "server.mjs"), "import net from 'node:net'; const url = new URL(process.argv[4]); net.createServer().listen(Number(url.port), url.hostname);\n");
  const sessionId = "local-test-123";
  try {
    const telemetry = await startLocalAppServerTelemetry({ sessionId, cwd: dir, codexExecutable: executable, onEvent: () => {}, onState: () => {} });
    assert.match(telemetry.appServerEndpoint, /^ws:\/\/127\.0\.0\.1:\d+$/);
    assert.match(telemetry.endpoint, /^ws:\/\/127\.0\.0\.1:\d+$/);
    stopLocalAppServerTelemetry(sessionId);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("direct collector discovers a TUI-created thread and resumes its structured stream", async () => {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const address = server.address();
  assert.equal(typeof address, "object");
  const port = typeof address === "object" ? address.port : 0;
  const events: StructuredProcessEvent[] = [];
  let collector: WebSocket | undefined;
  let firstResume = true;
  server.on("connection", (socket) => {
    socket.on("message", (raw) => {
      const request = JSON.parse(String(raw)) as { id?: number; method: string; params?: { clientInfo?: { name?: string } } };
      if (request.method === "initialize") {
        if (request.params?.clientInfo?.name === "promptopus") collector = socket;
        socket.send(JSON.stringify({ id: request.id, result: {} }));
      } else if (request.method === "thread/start") {
        socket.send(JSON.stringify({ id: request.id, result: { thread: { id: "thread-direct" } } }));
        for (const client of server.clients) client.send(JSON.stringify({ method: "thread/started", params: { thread: { id: "thread-direct" } } }));
      } else if (request.method === "thread/resume") {
        if (firstResume) { firstResume = false; socket.send(JSON.stringify({ id: request.id, error: { code: -32600, message: "no rollout found for thread id" } })); return; }
        socket.send(JSON.stringify({ id: request.id, result: { thread: { id: "thread-direct" } } }));
        socket.send(JSON.stringify({ method: "thread/tokenUsage/updated", params: { threadId: "thread-direct", turnId: "turn-1", tokenUsage: { last: { totalTokens: 20_000 }, modelContextWindow: 128_000 } } }));
        socket.send(JSON.stringify({ method: "turn/completed", params: { threadId: "thread-direct", turn: { id: "turn-1", status: "completed", items: [{ type: "userMessage", content: [] }] } } }));
      }
    });
  });
  const sessionId = "session-direct-123";
  let tui: WebSocket | undefined;
  try {
    const telemetry = await startDirectForwardedTelemetry({ sessionId, cwd: "/tmp", onEvent: (event) => events.push(event), onState: () => {} }, port, `ws://127.0.0.1:${port}`);
    assert.equal(telemetry.endpoint, telemetry.appServerEndpoint);
    tui = new WebSocket(telemetry.endpoint);
    await new Promise<void>((resolve) => tui?.once("open", () => resolve()));
    tui.send(JSON.stringify({ id: 10, method: "initialize", params: { clientInfo: { name: "tui", version: "1" } } }));
    tui.send(JSON.stringify({ id: 11, method: "thread/start", params: {} }));
    await waitFor(() => events.some((event) => event.method === "turn/completed"));
    assert.ok(collector);
    assert.equal(events.filter((event) => event.method === "promptopus/telemetry/mapped").length, 1);
    assert.equal(events.filter((event) => event.method === "thread/tokenUsage/updated").length, 1);
    stopLocalAppServerTelemetry(sessionId);
    assert.equal(tui.readyState, WebSocket.OPEN, "TUI stays connected while Promptopus collector restarts");
    await startDirectForwardedTelemetry({ sessionId, cwd: "/tmp", initialThreadId: "thread-direct", onEvent: (event) => events.push(event), onState: () => {} }, port, `ws://127.0.0.1:${port}`);
    await waitFor(() => events.filter((event) => event.method === "turn/completed").length >= 2);
    assert.equal(tui.readyState, WebSocket.OPEN);
  } finally {
    tui?.close();
    stopLocalAppServerTelemetry(sessionId);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
