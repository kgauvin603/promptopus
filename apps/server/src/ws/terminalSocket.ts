import type { IncomingMessage } from "node:http";
import { WebSocket, WebSocketServer } from "ws";
import type { RawData } from "ws";
import type { ClientToServerMessage, ServerToClientMessage } from "@codex-mux/shared/protocol";
import { isTerminalSize } from "@codex-mux/shared/protocol";
import type { OwnerTokenAuth } from "../auth/ownerToken.js";
import type { SessionManager } from "../sessions/SessionManager.js";
import { toErrorMessage } from "../utils/assert.js";

export interface TerminalSocketOptions {
  auth: OwnerTokenAuth;
  sessionManager: SessionManager;
  publicOrigin: string;
  maxInputBytes: number;
  logger?: Pick<Console, "debug" | "warn">;
}

export function createTerminalSocketServer(options: TerminalSocketOptions): WebSocketServer {
  const maxPayload = Math.max(options.maxInputBytes + 8192, 64 * 1024);
  const wss = new WebSocketServer({ noServer: true, maxPayload });
  const logger = options.logger ?? console;

  wss.on("connection", (ws) => {
    const attached = new Set<string>();
    const send = (message: ServerToClientMessage) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
    };

    send(options.sessionManager.hello());

    ws.on("message", (raw) => {
      try {
        const message = parseClientMessage(raw, { maxInputBytes: options.maxInputBytes });
        switch (message.type) {
          case "createSession": {
            const session = options.sessionManager.create({
              hostId: message.hostId,
              cwd: message.cwd,
              ...(message.name === undefined ? {} : { name: message.name }),
              size: message.size,
              actor: "local-owner"
            }, send);
            attached.add(session.id);
            send({ type: "sessionCreated", requestId: message.requestId, session });
            send({ type: "sessionUpdated", session: { ...session, status: "connected", updatedAt: new Date().toISOString() } });
            break;
          }
          case "attachSession": {
            const session = options.sessionManager.attach(message.sessionId, send, message.size);
            attached.add(message.sessionId);
            send({ type: "sessionUpdated", session });
            break;
          }
          case "input":
            options.sessionManager.write(message.sessionId, message.data);
            break;
          case "resize":
            options.sessionManager.resize(message.sessionId, message.size);
            break;
          case "invalidResize":
            logger.debug(`Ignoring invalid terminal resize for session ${message.sessionId}: ${message.reason}`);
            break;
          case "detachSession":
            {
              const session = options.sessionManager.detach(message.sessionId, send);
              if (session) send({ type: "sessionUpdated", session });
            }
            attached.delete(message.sessionId);
            break;
          case "terminateSession": {
            const session = options.sessionManager.terminate(message.sessionId, "local-owner");
            send({ type: "sessionUpdated", session });
            break;
          }
          case "ping":
            send({ type: "pong", requestId: message.requestId, serverTime: new Date().toISOString() });
            break;
        }
      } catch (error) {
        send({ type: "error", code: "bad_request", message: toErrorMessage(error) });
      }
    });

    ws.on("close", () => {
      for (const sessionId of attached) options.sessionManager.detach(sessionId, send);
      options.sessionManager.detachSender(send);
    });
  });

  return wss;
}

export function authorizeUpgrade(options: TerminalSocketOptions, request: IncomingMessage): boolean {
  if (!isAllowedBrowserOrigin(request.headers.origin, options.publicOrigin)) return false;
  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  const token = url.searchParams.get("token");
  return options.auth.isAuthorizedUpgrade(request, token);
}

export function isAllowedBrowserOrigin(origin: string | undefined, publicOrigin: string): boolean {
  if (!origin) return true;
  const allowed = new Set([
    publicOrigin,
    "http://127.0.0.1:5173",
    "http://localhost:5173",
    "http://127.0.0.1:4321",
    "http://localhost:4321"
  ]);
  return allowed.has(origin) || isLoopbackHttpOrigin(origin);
}

function isLoopbackHttpOrigin(origin: string): boolean {
  try {
    const url = new URL(origin);
    return (
      (url.protocol === "http:" || url.protocol === "https:") &&
      ["127.0.0.1", "localhost", "::1", "[::1]"].includes(url.hostname)
    );
  } catch {
    return false;
  }
}

interface ClientMessageLimits {
  maxInputBytes: number;
}

export interface InvalidResizeMessage {
  type: "invalidResize";
  sessionId: string;
  reason: string;
}

export type ParsedClientMessage = ClientToServerMessage | InvalidResizeMessage;

export function parseClientMessage(raw: RawData | string, limits: ClientMessageLimits): ParsedClientMessage {
  const rawText = rawToString(raw);
  const parsed = JSON.parse(rawText) as Partial<ClientToServerMessage>;
  if (!parsed || typeof parsed !== "object" || typeof parsed.type !== "string") {
    throw new Error("Invalid message");
  }

  switch (parsed.type) {
    case "createSession":
      if (typeof parsed.requestId !== "string") throw new Error("requestId is required");
      if (typeof parsed.hostId !== "string") throw new Error("hostId is required");
      if (typeof parsed.cwd !== "string") throw new Error("cwd is required");
      if (!isTerminalSize(parsed.size)) throw new Error("valid terminal size is required");
      if (parsed.name !== undefined && typeof parsed.name !== "string") throw new Error("name must be a string");
      return parsed as ClientToServerMessage;
    case "attachSession":
      if (typeof parsed.requestId !== "string") throw new Error("requestId is required");
      if (typeof parsed.sessionId !== "string") throw new Error("sessionId is required");
      if (!isTerminalSize(parsed.size)) throw new Error("valid terminal size is required");
      return parsed as ClientToServerMessage;
    case "input":
      if (typeof parsed.sessionId !== "string") throw new Error("sessionId is required");
      if (typeof parsed.data !== "string") throw new Error("data is required");
      if (Buffer.byteLength(parsed.data, "utf8") > limits.maxInputBytes) {
        throw new Error(`input data exceeds ${limits.maxInputBytes} bytes`);
      }
      return parsed as ClientToServerMessage;
    case "resize":
      if (typeof parsed.sessionId !== "string") throw new Error("sessionId is required");
      if (!isTerminalSize(parsed.size)) {
        return {
          type: "invalidResize",
          sessionId: parsed.sessionId,
          reason: "valid terminal size is required"
        };
      }
      return parsed as ClientToServerMessage;
    case "detachSession":
      if (typeof parsed.sessionId !== "string") throw new Error("sessionId is required");
      return parsed as ClientToServerMessage;
    case "terminateSession":
      if (typeof parsed.requestId !== "string") throw new Error("requestId is required");
      if (typeof parsed.sessionId !== "string") throw new Error("sessionId is required");
      return parsed as ClientToServerMessage;
    case "ping":
      if (typeof parsed.requestId !== "string") throw new Error("requestId is required");
      return parsed as ClientToServerMessage;
    default:
      throw new Error(`Unsupported message type: ${(parsed as { type: string }).type}`);
  }
}

function rawToString(raw: RawData | string): string {
  if (typeof raw === "string") return raw;
  if (Array.isArray(raw)) return Buffer.concat(raw).toString("utf8");
  if (raw instanceof ArrayBuffer) return Buffer.from(raw).toString("utf8");
  return raw.toString("utf8");
}
