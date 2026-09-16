import { spawn, type ChildProcess } from "node:child_process";
import { createServer as createHttpServer, type Server } from "node:http";
import { createConnection, createServer } from "node:net";
import WebSocket, { WebSocketServer } from "ws";
import type { StructuredProcessEvent } from "../sessions/TerminalProcess.js";

export interface LocalAppServerTelemetryOptions {
  sessionId: string;
  cwd: string;
  /** Absolute path resolved by the local-session preflight when available. */
  codexExecutable?: string;
  onEvent(event: StructuredProcessEvent): void;
  onState(state: "connecting" | "connected" | "disconnected", reason?: string): void;
}

interface RunningTelemetry {
  endpoint: string;
  stop(): void;
}

const running = new Map<string, RunningTelemetry>();

/**
 * Starts one App Server for one opt-in local session. The visible TUI connects
 * to this endpoint with --remote; the collector only observes the TUI-created
 * thread and never calls thread/start itself.
 */
export async function startLocalAppServerTelemetry(options: LocalAppServerTelemetryOptions): Promise<RunningTelemetry> {
  const existing = running.get(options.sessionId);
  if (existing) return existing;

  options.onState("connecting");
  const appServerPort = await allocateLoopbackPort();
  const proxyPort = await allocateLoopbackPort();
  const appServerEndpoint = `ws://127.0.0.1:${appServerPort}`;
  const endpoint = `ws://127.0.0.1:${proxyPort}`;
  const appServer = spawn(options.codexExecutable ?? "codex", ["app-server", "--listen", appServerEndpoint], { stdio: ["ignore", "ignore", "ignore"], windowsHide: true });
  // Attach this immediately: a missing executable otherwise emits an unhandled
  // child-process error before the readiness check can turn it into telemetry's
  // safe fallback behavior.
  appServer.once("error", () => options.onState("disconnected", "Codex App Server could not start."));
  try {
    await waitForReady(appServerPort, appServer);
    const proxy = new TelemetryProxy(appServerEndpoint, options);
    await proxy.listen(proxyPort);
    const entry: RunningTelemetry = {
      endpoint,
      stop() {
        proxy.stop();
        appServer.kill();
        running.delete(options.sessionId);
      }
    };
    running.set(options.sessionId, entry);
    appServer.once("exit", () => options.onState("disconnected", "Codex App Server exited."));
    return entry;
  } catch (error) {
    appServer.kill();
    const message = error instanceof Error ? error.message : "Codex App Server telemetry is unavailable.";
    options.onState("disconnected", message);
    throw error;
  }
}

export function stopLocalAppServerTelemetry(sessionId: string): void {
  running.get(sessionId)?.stop();
}

/**
 * The App Server scopes turn notifications to the WebSocket that owns the
 * rollout. A second observer can see thread/started but cannot resume that
 * in-memory rollout. Proxy the TUI's one loopback connection instead, which
 * lets us observe the exact same-thread notification stream without issuing
 * control-plane requests or changing the TUI protocol.
 */
class TelemetryProxy {
  private readonly server = new WebSocketServer({ noServer: true });
  private readonly httpServer: Server = createHttpServer();
  private listening = false;
  private downstream: WebSocket | undefined;
  private upstream: WebSocket | undefined;
  private threadId: string | undefined;

  constructor(private readonly appServerEndpoint: string, private readonly options: LocalAppServerTelemetryOptions) {}

  async listen(port: number): Promise<void> {
    this.server.on("connection", (downstream) => this.connectTui(downstream));
    this.httpServer.on("upgrade", (request, socket, head) => {
      this.server.handleUpgrade(request, socket, head, (downstream) => this.server.emit("connection", downstream, request));
    });
    await new Promise<void>((resolve, reject) => {
      this.httpServer.once("error", reject);
      this.httpServer.listen(port, "127.0.0.1", resolve);
    });
    this.listening = true;
  }

  stop(): void {
    this.downstream?.close();
    this.upstream?.close();
    if (this.listening) this.httpServer.close();
    this.listening = false;
  }

  private connectTui(downstream: WebSocket): void {
    if (this.downstream) {
      downstream.close(1008, "Only one Codex TUI may use this private telemetry proxy.");
      return;
    }
    this.downstream = downstream;
    const upstream = this.upstream = new WebSocket(this.appServerEndpoint);
    const pendingMessages: Array<{ raw: WebSocket.RawData; isBinary: boolean }> = [];
    const forwardToUpstream = (raw: WebSocket.RawData, isBinary: boolean) => {
      if (upstream.readyState === WebSocket.OPEN) upstream.send(raw, { binary: isBinary });
      else if (upstream.readyState === WebSocket.CONNECTING) pendingMessages.push({ raw, isBinary });
    };
    downstream.on("message", (raw, isBinary) => {
      this.handleTuiRequest(String(raw));
      forwardToUpstream(raw, isBinary);
    });
    upstream.on("open", () => {
      for (const message of pendingMessages) upstream.send(message.raw, { binary: message.isBinary });
      pendingMessages.length = 0;
    });
    upstream.on("message", (raw, isBinary) => {
      this.handle(String(raw));
      if (downstream.readyState === WebSocket.OPEN) downstream.send(raw, { binary: isBinary });
    });
    upstream.on("error", () => downstream.close(1011, "Codex App Server connection failed."));
    upstream.on("close", () => {
      if (this.upstream === upstream) this.options.onState("disconnected", "Codex App Server connection closed.");
      if (downstream.readyState === WebSocket.OPEN) downstream.close();
    });
    downstream.on("close", () => {
      if (this.downstream === downstream) this.downstream = undefined;
      if (upstream.readyState === WebSocket.OPEN) upstream.close();
    });
  }

  private handle(raw: string): void {
    let message: { id?: unknown; method?: unknown; params?: unknown; error?: unknown };
    try { message = JSON.parse(raw) as typeof message; } catch { return; }
    if (message.method === "thread/started") {
      const thread = objectValue(objectValue(message.params)?.thread);
      const threadId = stringValue(thread?.id);
      // This App Server is private to exactly one Promptopus session, so its
      // first TUI-created thread is the authoritative binding. Do not create
      // or discover threads through the account-wide thread list.
      if (threadId) this.mapThread(threadId);
      return;
    }
    if ((message.method === "thread/tokenUsage/updated" || message.method === "turn/completed") && this.isMappedThread(message.params)) {
      this.options.onEvent({
        kind: message.method.startsWith("thread/") ? "thread" : "turn",
        method: message.method,
        summary: message.method,
        details: { params: message.params }
      });
    }
  }

  private isMappedThread(params: unknown): boolean {
    return stringValue(objectValue(params)?.threadId) === this.threadId;
  }

  private handleTuiRequest(raw: string): void {
    const threadId = threadIdFromTuiResumeRequest(raw);
    if (threadId) this.mapThread(threadId);
  }

  private mapThread(threadId: string): void {
    if (this.threadId) return;
    // A resumed TUI does not emit thread/started. Its thread/resume request
    // carries the exact thread ID, which is the same authoritative mapping
    // without relying on card state, CWD, or a thread list.
    this.threadId = threadId;
    this.options.onState("connected");
    this.options.onEvent({ kind: "thread", method: "promptopus/telemetry/mapped", summary: "Codex TUI thread mapped", details: { threadId } });
  }

}

export function threadIdFromTuiResumeRequest(raw: string): string | undefined {
  let message: { method?: unknown; params?: unknown };
  try { message = JSON.parse(raw) as typeof message; } catch { return undefined; }
  if (message.method !== "thread/resume") return undefined;
  return stringValue(objectValue(message.params)?.threadId);
}

async function allocateLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen({ host: "127.0.0.1", port: 0 }, () => {
      const address = server.address();
      server.close((error) => error ? reject(error) : typeof address === "object" && address ? resolve(address.port) : reject(new Error("Unable to allocate loopback port.")));
    });
  });
}

async function waitForReady(port: number, child: ChildProcess): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error("Codex App Server exited during startup.");
    try {
      await new Promise<void>((resolve, reject) => {
        const socket = createConnection({ host: "127.0.0.1", port });
        socket.once("connect", () => { socket.end(); resolve(); });
        socket.once("error", reject);
      });
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 75));
    }
  }
  throw new Error("Codex App Server did not become ready.");
}

function objectValue(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" ? value as Record<string, unknown> : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}
