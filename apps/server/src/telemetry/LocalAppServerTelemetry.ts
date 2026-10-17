import { spawn, type ChildProcess } from "node:child_process";
import { execFileSync } from "node:child_process";
import { createServer as createHttpServer, type Server } from "node:http";
import { createConnection, createServer } from "node:net";
import WebSocket, { WebSocketServer } from "ws";
import type { StructuredProcessEvent } from "../sessions/TerminalProcess.js";

export interface LocalAppServerTelemetryOptions {
  sessionId: string;
  cwd: string;
  /** Absolute path resolved by the local-session preflight when available. */
  codexExecutable?: string;
  initialThreadId?: string;
  onEvent(event: StructuredProcessEvent): void;
  onState(state: "connecting" | "connected" | "disconnected", reason?: string): void;
}

interface RunningTelemetry {
  endpoint: string;
  appServerEndpoint: string;
  appServerPid?: number;
  stop(): void;
}

const running = new Map<string, RunningTelemetry>();
const starting = new Map<string, Promise<RunningTelemetry>>();

/**
 * Starts one App Server for one opt-in local session. The visible TUI connects
 * to this endpoint with --remote; the collector only observes the TUI-created
 * thread and never calls thread/start itself.
 */
export async function startLocalAppServerTelemetry(options: LocalAppServerTelemetryOptions): Promise<RunningTelemetry> {
  const existing = running.get(options.sessionId);
  if (existing) return existing;
  const pending = starting.get(options.sessionId);
  if (pending) return pending;
  const launch = startOwnedAppServer(options, false);
  starting.set(options.sessionId, launch);
  try { return await launch; } finally { starting.delete(options.sessionId); }
}

export async function startDirectLocalAppServerTelemetry(options: LocalAppServerTelemetryOptions): Promise<RunningTelemetry> {
  const existing = running.get(options.sessionId);
  if (existing) return existing;
  const pending = starting.get(options.sessionId);
  if (pending) return pending;
  const launch = startOwnedAppServer(options, true);
  starting.set(options.sessionId, launch);
  try { return await launch; } finally { starting.delete(options.sessionId); }
}

async function startOwnedAppServer(options: LocalAppServerTelemetryOptions, direct: boolean): Promise<RunningTelemetry> {
  options.onState("connecting");
  const appServerPort = await allocateLoopbackPort();
  const proxyPort = direct ? undefined : await allocateLoopbackPort();
  const appServerEndpoint = `ws://127.0.0.1:${appServerPort}`;
  const endpoint = direct ? appServerEndpoint : `ws://127.0.0.1:${proxyPort}`;
  const appServer = spawn(options.codexExecutable ?? "codex", ["app-server", "--listen", appServerEndpoint], { stdio: ["ignore", "ignore", "ignore"], windowsHide: true });
  let collector: AppServerCollector | undefined;
  // Attach this immediately: a missing executable otherwise emits an unhandled
  // child-process error before the readiness check can turn it into telemetry's
  // safe fallback behavior.
  appServer.once("error", () => options.onState("disconnected", "Codex App Server could not start."));
  try {
    await waitForReady(appServerPort, appServer);
    const proxy = direct ? undefined : new TelemetryProxy(appServerEndpoint, options);
    collector = direct ? new AppServerCollector(appServerEndpoint, options.initialThreadId, options) : undefined;
    if (proxy && proxyPort) await proxy.listen(proxyPort);
    if (collector) { collector.start(); await collector.waitUntilInitialized(); }
    const entry: RunningTelemetry = {
      endpoint,
      appServerEndpoint,
      ...(appServer.pid ? { appServerPid: appServer.pid } : {}),
      stop() {
        proxy?.stop();
        collector?.stop();
        appServer.kill();
        running.delete(options.sessionId);
      }
    };
    running.set(options.sessionId, entry);
    appServer.once("exit", () => options.onState("disconnected", "Codex App Server exited."));
    return entry;
  } catch (error) {
    collector?.stop();
    appServer.kill();
    const message = error instanceof Error ? error.message : "Codex App Server telemetry is unavailable.";
    options.onState("disconnected", message);
    throw error;
  }
}

/** The SSH adapter owns the remote App Server and local forward. */
export async function startForwardedAppServerTelemetry(options: LocalAppServerTelemetryOptions, forwardPort: number): Promise<RunningTelemetry> {
  const existing = running.get(options.sessionId);
  if (existing) return existing;
  const pending = starting.get(options.sessionId);
  if (pending) return pending;
  const launch = startForwardedProxy(options, forwardPort);
  starting.set(options.sessionId, launch);
  try { return await launch; } finally { starting.delete(options.sessionId); }
}

export async function startDirectForwardedTelemetry(options: LocalAppServerTelemetryOptions, forwardPort: number, remoteEndpoint: string): Promise<RunningTelemetry> {
  const existing = running.get(options.sessionId);
  if (existing) return existing;
  const collector = new AppServerCollector(`ws://127.0.0.1:${forwardPort}`, options.initialThreadId, options);
  collector.start();
  try { await collector.waitUntilInitialized(); } catch (error) { collector.stop(); throw error; }
  const entry: RunningTelemetry = { endpoint: remoteEndpoint, appServerEndpoint: remoteEndpoint, stop() { collector.stop(); running.delete(options.sessionId); } };
  running.set(options.sessionId, entry);
  return entry;
}

export async function recoverDirectLocalTelemetry(options: LocalAppServerTelemetryOptions, endpoint: string, appServerPid?: number): Promise<RunningTelemetry> {
  const existing = running.get(options.sessionId);
  if (existing) return existing;
  const url = new URL(endpoint);
  if (url.protocol !== "ws:" || url.hostname !== "127.0.0.1") throw new Error("Saved App Server endpoint must be loopback.");
  const collector = new AppServerCollector(endpoint, options.initialThreadId, options);
  collector.start();
  try { await collector.waitUntilInitialized(); } catch (error) { collector.stop(); throw error; }
  const entry: RunningTelemetry = { endpoint, appServerEndpoint: endpoint, ...(appServerPid ? { appServerPid } : {}), stop() { collector.stop(); stopRecoveredAppServer(appServerPid, endpoint); running.delete(options.sessionId); } };
  running.set(options.sessionId, entry);
  return entry;
}

async function startForwardedProxy(options: LocalAppServerTelemetryOptions, forwardPort: number): Promise<RunningTelemetry> {
  options.onState("connecting");
  const proxyPort = await allocateLoopbackPort();
  const endpoint = `ws://127.0.0.1:${proxyPort}`;
  const proxy = new TelemetryProxy(`ws://127.0.0.1:${forwardPort}`, options);
  await proxy.listen(proxyPort);
  const entry: RunningTelemetry = { endpoint, appServerEndpoint: `ws://127.0.0.1:${forwardPort}`, stop() { proxy.stop(); running.delete(options.sessionId); } };
  running.set(options.sessionId, entry);
  return entry;
}

export async function recoverLocalAppServerTelemetry(options: LocalAppServerTelemetryOptions, appServerEndpoint: string, proxyEndpoint: string, appServerPid?: number): Promise<RunningTelemetry> {
  const existing = running.get(options.sessionId);
  if (existing) return existing;
  const upstream = new URL(appServerEndpoint);
  const downstream = new URL(proxyEndpoint);
  if (upstream.protocol !== "ws:" || upstream.hostname !== "127.0.0.1" || downstream.protocol !== "ws:" || downstream.hostname !== "127.0.0.1") throw new Error("Saved telemetry endpoints must be loopback WebSockets.");
  const port = Number(downstream.port);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("Saved proxy port is invalid.");
  await new Promise<void>((resolve, reject) => {
    const socket = createConnection({ host: "127.0.0.1", port: Number(upstream.port) });
    socket.setTimeout(1500);
    socket.once("connect", () => { socket.end(); resolve(); });
    socket.once("error", reject);
    socket.once("timeout", () => { socket.destroy(); reject(new Error("Saved App Server endpoint is unavailable.")); });
  });
  const proxy = new TelemetryProxy(appServerEndpoint, options);
  await proxy.listen(port);
  const entry: RunningTelemetry = { endpoint: proxyEndpoint, appServerEndpoint, ...(appServerPid ? { appServerPid } : {}), stop() { proxy.stop(); stopRecoveredAppServer(appServerPid, appServerEndpoint); running.delete(options.sessionId); } };
  running.set(options.sessionId, entry);
  return entry;
}

export function stopRecoveredAppServer(pid: number | undefined, endpoint: string): void {
  if (!pid || !Number.isSafeInteger(pid) || pid <= 0) return;
  try {
    const command = execFileSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8", timeout: 2000 });
    if (command.includes("app-server") && command.includes(endpoint)) process.kill(pid);
  } catch { /* Process already exited or no longer matches this managed server. */ }
}

export function stopLocalAppServerTelemetry(sessionId: string): void {
  running.get(sessionId)?.stop();
}

/**
 * Last-in-directory resume does not reveal its exact thread ID before the TUI
 * connects. The loopback proxy observes that TUI resume request, then forwards
 * only the mapped thread's structured notifications.
 */
class TelemetryProxy {
  private readonly server = new WebSocketServer({ noServer: true });
  private readonly httpServer: Server = createHttpServer();
  private listening = false;
  private downstream: WebSocket | undefined;
  private upstream: WebSocket | undefined;
  private threadId: string | undefined;
  private collector: AppServerCollector | undefined;
  private readonly pendingTurns = new Map<string | number, string>();

  constructor(private readonly appServerEndpoint: string, private readonly options: LocalAppServerTelemetryOptions) {
    if (options.initialThreadId) {
      this.threadId = options.initialThreadId;
      this.collector = new AppServerCollector(appServerEndpoint, options.initialThreadId, options);
      this.collector.start();
    }
  }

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
    this.collector?.stop();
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
    let upstream = this.upstream = new WebSocket(this.appServerEndpoint);
    let opened = false;
    let attempts = 0;
    const pendingMessages: Array<{ raw: WebSocket.RawData; isBinary: boolean }> = [];
    const forwardToUpstream = (raw: WebSocket.RawData, isBinary: boolean) => {
      if (upstream.readyState === WebSocket.OPEN) upstream.send(raw, { binary: isBinary });
      else pendingMessages.push({ raw, isBinary });
    };
    downstream.on("message", (raw, isBinary) => {
      this.handleTuiRequest(String(raw));
      forwardToUpstream(raw, isBinary);
    });
    const bindUpstream = (socket: WebSocket) => {
      socket.on("open", () => {
        opened = true;
        for (const message of pendingMessages) socket.send(message.raw, { binary: message.isBinary });
        pendingMessages.length = 0;
      });
      socket.on("message", (raw, isBinary) => {
        this.handle(String(raw));
        if (downstream.readyState === WebSocket.OPEN) downstream.send(raw, { binary: isBinary });
      });
      socket.on("error", () => { /* close handler owns retry and state */ });
      socket.on("close", () => {
        if (this.upstream !== socket) return;
        if (!opened && attempts++ < 40 && downstream.readyState === WebSocket.OPEN) {
          setTimeout(() => { if (downstream.readyState === WebSocket.OPEN) { upstream = this.upstream = new WebSocket(this.appServerEndpoint); bindUpstream(upstream); } }, 250).unref();
          return;
        }
        this.options.onState("disconnected", "Codex App Server connection closed.");
        if (downstream.readyState === WebSocket.OPEN) downstream.close();
      });
    };
    bindUpstream(upstream);
    downstream.on("close", () => {
      if (this.downstream === downstream) this.downstream = undefined;
      if (upstream.readyState === WebSocket.OPEN) upstream.close();
    });
  }

  private handle(raw: string): void {
    let message: { id?: unknown; method?: unknown; params?: unknown; result?: unknown; error?: unknown };
    try { message = JSON.parse(raw) as typeof message; } catch { return; }
    if ((typeof message.id === "string" || typeof message.id === "number") && this.pendingTurns.has(message.id)) {
      const threadId = this.pendingTurns.get(message.id);
      this.pendingTurns.delete(message.id);
      const turnId = stringValue(objectValue(objectValue(message.result)?.turn)?.id);
      if (!message.error && threadId === this.threadId && turnId) this.options.onEvent({ kind: "turn", method: "promptopus/turn/submitted", summary: "TUI turn submitted", details: { params: { threadId, turnId } } });
    }
    if (message.method === "thread/started") {
      const thread = objectValue(objectValue(message.params)?.thread);
      const threadId = stringValue(thread?.id);
      // This App Server is private to exactly one Promptopus session, so its
      // first TUI-created thread is the authoritative binding. Do not create
      // or discover threads through the account-wide thread list.
      if (threadId) this.mapThread(threadId);
      return;
    }
    if ((message.method === "thread/tokenUsage/updated" || message.method === "turn/completed" || message.method === "item/started" || message.method === "item/completed") && this.isMappedThread(message.params)) {
      const params = objectValue(message.params);
      const item = objectValue(params?.item);
      this.options.onEvent({
        kind: message.method.startsWith("thread/") ? "thread" : "turn",
        method: message.method,
        summary: message.method,
        details: { params: message.method.startsWith("item/") ? { threadId: params?.threadId, turnId: params?.turnId, item: { type: item?.type } } : message.params }
      });
    }
  }

  private isMappedThread(params: unknown): boolean {
    return stringValue(objectValue(params)?.threadId) === this.threadId;
  }

  private handleTuiRequest(raw: string): void {
    try {
      const request = JSON.parse(raw) as { id?: unknown; method?: unknown; params?: unknown };
      if (request.method === "turn/start" && (typeof request.id === "string" || typeof request.id === "number")) {
        const threadId = stringValue(objectValue(request.params)?.threadId);
        if (threadId && threadId === this.threadId) this.pendingTurns.set(request.id, threadId);
      }
    } catch { /* Ignore malformed TUI data; the App Server validates it. */ }
    const threadId = threadIdFromTuiResumeRequest(raw);
    if (threadId) this.mapThread(threadId);
  }

  private mapThread(threadId: string): void {
    if (this.threadId) return;
    // A resumed TUI does not emit thread/started. Its thread/resume request
    // carries the exact thread ID, which is the same authoritative mapping
    // without relying on card state, CWD, or a thread list.
    this.threadId = threadId;
    this.collector = new AppServerCollector(this.appServerEndpoint, threadId, this.options);
    this.collector.start();
    this.options.onState("connected");
    this.options.onEvent({ kind: "thread", method: "promptopus/telemetry/mapped", summary: "Codex TUI thread mapped", details: { threadId } });
  }

}

class AppServerCollector {
  private socket: WebSocket | undefined;
  private stopped = false;
  private retry: NodeJS.Timeout | undefined;
  private attempts = 0;
  private resumeAttempts = 0;
  private resumeRetry: NodeJS.Timeout | undefined;
  private initialized = false;
  private readonly readyPromise: Promise<void>;
  private resolveReady: (() => void) | undefined;

  constructor(private readonly endpoint: string, private threadId: string | undefined, private readonly options: LocalAppServerTelemetryOptions) {
    this.readyPromise = new Promise((resolve) => { this.resolveReady = resolve; });
  }

  async waitUntilInitialized(): Promise<void> {
    let timeout: NodeJS.Timeout | undefined;
    try {
      await Promise.race([this.readyPromise, new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error("Collector initialization timed out.")), 15_000); })]);
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  }

  start(): void {
    if (this.stopped || this.socket) return;
    const socket = this.socket = new WebSocket(this.endpoint);
    socket.on("open", () => socket.send(JSON.stringify({ id: 1, method: "initialize", params: { clientInfo: { name: "promptopus", version: "0.1.0" } } })));
    socket.on("message", (raw) => {
      let message: { id?: unknown; result?: unknown; error?: unknown; method?: unknown; params?: unknown };
      try { message = JSON.parse(String(raw)) as typeof message; } catch { return; }
      if (message.id === 1) {
        if (message.error) { socket.close(); return; }
        socket.send(JSON.stringify({ method: "initialized" }));
        this.initialized = true;
        this.resolveReady?.();
        if (this.threadId) socket.send(JSON.stringify({ id: 2, method: "thread/resume", params: { threadId: this.threadId, excludeTurns: true } }));
        this.attempts = 0;
        this.options.onEvent({ kind: "thread", method: "promptopus/collector/initialized", summary: "Collector initialized", details: { threadId: this.threadId } });
        return;
      }
      if (message.method === "thread/started" && !this.threadId) {
        const id = stringValue(objectValue(objectValue(message.params)?.thread)?.id);
        if (id) {
          this.threadId = id;
          this.options.onEvent({ kind: "thread", method: "promptopus/telemetry/mapped", summary: "Codex TUI thread mapped", details: { threadId: id } });
          socket.send(JSON.stringify({ id: 2, method: "thread/resume", params: { threadId: id, excludeTurns: true } }));
        }
        return;
      }
      if (message.id === 2) {
        if (message.error) {
          const error = objectValue(message.error);
          if (stringValue(error?.message)?.startsWith("no rollout found") && this.threadId) {
            this.resumeRetry = setTimeout(() => {
              if (socket.readyState === WebSocket.OPEN && this.threadId) socket.send(JSON.stringify({ id: 2, method: "thread/resume", params: { threadId: this.threadId, excludeTurns: true } }));
            }, Math.min(2000, 100 * 2 ** Math.min(this.resumeAttempts++, 5)));
            this.resumeRetry.unref();
          } else socket.close();
        } else {
          this.resumeAttempts = 0;
          this.options.onState("connected");
        }
        return;
      }
      if (message.method === "thread/tokenUsage/updated" || message.method === "turn/completed" || message.method === "item/started" || message.method === "item/completed") {
        if (!this.threadId || stringValue(objectValue(message.params)?.threadId) !== this.threadId) return;
        const params = objectValue(message.params);
        const item = objectValue(params?.item);
        this.options.onEvent({ kind: message.method.startsWith("thread/") ? "thread" : "turn", method: message.method, summary: message.method, details: { params: message.method.startsWith("item/") ? { threadId: params?.threadId, turnId: params?.turnId, item: { type: item?.type } } : message.params } });
      }
    });
    socket.on("error", () => { /* close handler reconnects */ });
    socket.on("close", () => {
      if (this.socket === socket) this.socket = undefined;
      this.initialized = false;
      if (this.resumeRetry) clearTimeout(this.resumeRetry);
      if (this.stopped) return;
      this.options.onState("connecting", "Collector reconnecting.");
      this.retry = setTimeout(() => this.start(), Math.min(15_000, 250 * 2 ** Math.min(this.attempts++, 6)));
      this.retry.unref();
    });
  }

  stop(): void {
    this.stopped = true;
    if (this.retry) clearTimeout(this.retry);
    if (this.resumeRetry) clearTimeout(this.resumeRetry);
    this.socket?.close();
  }
}

export function threadIdFromTuiResumeRequest(raw: string): string | undefined {
  let message: { method?: unknown; params?: unknown };
  try { message = JSON.parse(raw) as typeof message; } catch { return undefined; }
  if (message.method !== "thread/resume") return undefined;
  return stringValue(objectValue(message.params)?.threadId);
}

export async function allocateLoopbackPort(): Promise<number> {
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
