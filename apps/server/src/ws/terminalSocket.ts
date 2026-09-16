import type { IncomingMessage } from "node:http";
import { WebSocket, WebSocketServer } from "ws";
import type { RawData } from "ws";
import type { ClientToServerMessage, HostDiagnosticResult, ServerToClientMessage } from "@promptopus/shared/protocol";
import { isTerminalSize } from "@promptopus/shared/protocol";
import type { OwnerTokenAuth } from "../auth/ownerToken.js";
import { SavedSpecificationReferenceSendError, type SessionManager } from "../sessions/SessionManager.js";
import { toErrorMessage } from "../utils/assert.js";

export interface TerminalSocketOptions {
  auth: OwnerTokenAuth;
  sessionManager: SessionManager;
  publicOrigin: string;
  maxInputBytes: number;
  maxPromptPasteBytes?: number;
  logger?: Pick<Console, "debug" | "warn">;
}

export function createTerminalSocketServer(options: TerminalSocketOptions): WebSocketServer {
  const maxPromptPasteBytes = options.maxPromptPasteBytes ?? 200 * 1024;
  const maxPayload = Math.max(options.maxInputBytes + 8192, maxPromptPasteBytes + 8192, 64 * 1024);
  const wss = new WebSocketServer({ noServer: true, maxPayload });
  const logger = options.logger ?? console;

  wss.on("connection", (ws) => {
    const attached = new Set<string>();
    const send = (message: ServerToClientMessage) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
    };

    send(options.sessionManager.hello());

    const handleMessage = async (raw: RawData) => {
      try {
        const message = parseClientMessage(raw, {
          maxInputBytes: options.maxInputBytes,
          maxPromptPasteBytes
        });
        switch (message.type) {
          case "createSession": {
            if (!message.skipPreflight) {
              const preflight = await options.sessionManager.preflightCreate({
                hostId: message.hostId,
                cwd: message.cwd,
                actor: "local-owner"
              });
              if (preflight && !preflight.ok) {
                send({
                  type: "error",
                  requestId: message.requestId,
                  code: "preflight_failed",
                  message: preflightFailureMessage(preflight),
                  preflight
                });
                break;
              }
            }
            const session = options.sessionManager.create({
              hostId: message.hostId,
              cwd: message.cwd,
              ...(message.name === undefined ? {} : { name: message.name }),
              size: message.size,
              actor: "local-owner",
              preflightSkipped: message.skipPreflight === true,
              resumeMode: message.resumeMode ?? "auto"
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
          case "sendPrompt":
            try {
              await options.sessionManager.sendPrompt({
                sessionId: message.sessionId,
                data: message.data,
                pressEnter: message.pressEnter,
                bracketedPaste: message.bracketedPaste,
                actor: "local-owner",
                onProgress: (progress) => {
                  send({
                    type: "promptSendProgress",
                    requestId: message.requestId,
                    sessionId: message.sessionId,
                    sentBytes: progress.sentBytes,
                    totalBytes: progress.totalBytes
                  });
                }
              });
              send({
                type: "promptSendResult",
                requestId: message.requestId,
                sessionId: message.sessionId,
                ok: true,
                message: "Prompt sent."
              });
            } catch (error) {
              send({
                type: "promptSendResult",
                requestId: message.requestId,
                sessionId: message.sessionId,
                ok: false,
                message: toErrorMessage(error),
                ...(error instanceof SavedSpecificationReferenceSendError ? { savedSpecification: error.savedSpecification } : {})
              });
            }
            break;
          case "savePromptSpecificationAndSendReference":
            try {
              const savedSpecification = await options.sessionManager.savePromptSpecificationAndSendReference({
                sessionId: message.sessionId,
                data: message.data,
                destinationDirectory: message.destinationDirectory,
                filename: message.filename,
                referenceInstruction: message.referenceInstruction,
                pressEnter: message.pressEnter,
                bracketedPaste: message.bracketedPaste,
                actor: "local-owner",
                onProgress: (progress) => {
                  send({
                    type: "promptSendProgress",
                    requestId: message.requestId,
                    sessionId: message.sessionId,
                    sentBytes: progress.sentBytes,
                    totalBytes: progress.totalBytes
                  });
                }
              });
              send({
                type: "promptSendResult",
                requestId: message.requestId,
                sessionId: message.sessionId,
                ok: true,
                message: `Specification saved to ${savedSpecification.relativePath}; reference prompt sent.`,
                savedSpecification
              });
            } catch (error) {
              send({
                type: "promptSendResult",
                requestId: message.requestId,
                sessionId: message.sessionId,
                ok: false,
                message: toErrorMessage(error)
              });
            }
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
          case "requestSaveAndCloseSession": {
            const session = options.sessionManager.requestSaveAndClose(message.sessionId, "local-owner", message.requestId);
            send({ type: "sessionUpdated", session });
            break;
          }
          case "deleteSession": {
            const result = options.sessionManager.deleteSession(message.sessionId, "local-owner", message.mode, message.requestId);
            if (result.deleted) {
              attached.delete(message.sessionId);
              send({ type: "sessionDeleted", requestId: message.requestId, sessionId: message.sessionId });
            } else if (result.session) {
              send({ type: "sessionUpdated", session: result.session });
            }
            break;
          }
          case "terminateSession": {
            const session = options.sessionManager.terminate(message.sessionId, "local-owner");
            send({ type: "sessionUpdated", session });
            break;
          }
          case "clearFailedSessions": {
            const sessionIds = options.sessionManager.clearFailedSessions("local-owner");
            for (const sessionId of sessionIds) attached.delete(sessionId);
            send({ type: "sessionsCleared", requestId: message.requestId, sessionIds });
            break;
          }
          case "clearEndedSessions": {
            const sessionIds = options.sessionManager.clearEndedSessions("local-owner");
            for (const sessionId of sessionIds) attached.delete(sessionId);
            send({ type: "sessionsCleared", requestId: message.requestId, sessionIds });
            break;
          }
          case "forgetResumeMemory": {
            const memory = options.sessionManager.forgetResumeMemory({
              hostId: message.hostId,
              cwd: message.cwd,
              sessionName: message.sessionName,
              actor: "local-owner"
            });
            if (memory) send({ type: "resumeMemoryUpdated", memory });
            send({ type: "resumeMemoryList", requestId: message.requestId, memory: options.sessionManager.listResumeMemory() });
            break;
          }
          case "listResumeMemory": {
            send({ type: "resumeMemoryList", requestId: message.requestId, memory: options.sessionManager.listResumeMemory() });
            break;
          }
          case "refreshAccountUsage": {
            const usageMetrics = await options.sessionManager.refreshAccountUsage();
            send({ type: "usageMetricsUpdated", requestId: message.requestId, usageMetrics });
            break;
          }
          case "clearNotCapturedResumeMemory": {
            options.sessionManager.clearNotCapturedResumeMemory("local-owner");
            send({ type: "resumeMemoryList", requestId: message.requestId, memory: options.sessionManager.listResumeMemory() });
            break;
          }
          case "ping":
            send({ type: "pong", requestId: message.requestId, serverTime: new Date().toISOString() });
            break;
        }
      } catch (error) {
        send({ type: "error", code: "bad_request", message: toErrorMessage(error) });
      }
    };

    ws.on("message", (raw) => {
      void handleMessage(raw);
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
  maxPromptPasteBytes?: number;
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
      if (parsed.skipPreflight !== undefined && typeof parsed.skipPreflight !== "boolean") throw new Error("skipPreflight must be a boolean");
      if (parsed.resumeMode !== undefined && parsed.resumeMode !== "auto" && parsed.resumeMode !== "fresh") throw new Error("resumeMode must be auto or fresh");
      return {
        type: "createSession",
        requestId: parsed.requestId,
        hostId: parsed.hostId,
        cwd: parsed.cwd,
        ...(parsed.name === undefined ? {} : { name: parsed.name }),
        size: parsed.size,
        ...(parsed.skipPreflight === undefined ? {} : { skipPreflight: parsed.skipPreflight }),
        ...(parsed.resumeMode === undefined ? {} : { resumeMode: parsed.resumeMode })
      };
    case "attachSession":
      if (typeof parsed.requestId !== "string") throw new Error("requestId is required");
      if (typeof parsed.sessionId !== "string") throw new Error("sessionId is required");
      if (!isTerminalSize(parsed.size)) throw new Error("valid terminal size is required");
      return {
        type: "attachSession",
        requestId: parsed.requestId,
        sessionId: parsed.sessionId,
        size: parsed.size
      };
    case "input":
      if (typeof parsed.sessionId !== "string") throw new Error("sessionId is required");
      if (typeof parsed.data !== "string") throw new Error("data is required");
      if (Buffer.byteLength(parsed.data, "utf8") > limits.maxInputBytes) {
        throw new Error(`input data exceeds ${limits.maxInputBytes} bytes`);
      }
      return {
        type: "input",
        sessionId: parsed.sessionId,
        data: parsed.data
      };
    case "sendPrompt":
      if (typeof parsed.requestId !== "string") throw new Error("requestId is required");
      if (typeof parsed.sessionId !== "string") throw new Error("sessionId is required");
      if (typeof parsed.data !== "string") throw new Error("data is required");
      if (typeof parsed.pressEnter !== "boolean") throw new Error("pressEnter must be a boolean");
      if (typeof parsed.bracketedPaste !== "boolean") throw new Error("bracketedPaste must be a boolean");
      const maxPromptPasteBytes = limits.maxPromptPasteBytes ?? 200 * 1024;
      if (Buffer.byteLength(parsed.data, "utf8") > maxPromptPasteBytes) {
        throw new Error(`prompt data exceeds ${maxPromptPasteBytes} bytes`);
      }
      return {
        type: "sendPrompt",
        requestId: parsed.requestId,
        sessionId: parsed.sessionId,
        data: parsed.data,
        pressEnter: parsed.pressEnter,
        bracketedPaste: parsed.bracketedPaste
      };
    case "savePromptSpecificationAndSendReference":
      if (typeof parsed.requestId !== "string") throw new Error("requestId is required");
      if (typeof parsed.sessionId !== "string") throw new Error("sessionId is required");
      if (typeof parsed.data !== "string") throw new Error("data is required");
      if (typeof parsed.destinationDirectory !== "string") throw new Error("destinationDirectory is required");
      if (typeof parsed.filename !== "string") throw new Error("filename is required");
      if (typeof parsed.referenceInstruction !== "string") throw new Error("referenceInstruction is required");
      if (typeof parsed.pressEnter !== "boolean") throw new Error("pressEnter must be a boolean");
      if (typeof parsed.bracketedPaste !== "boolean") throw new Error("bracketedPaste must be a boolean");
      if (Buffer.byteLength(parsed.data, "utf8") > (limits.maxPromptPasteBytes ?? 200 * 1024)) {
        throw new Error(`prompt data exceeds ${limits.maxPromptPasteBytes ?? 200 * 1024} bytes`);
      }
      return {
        type: "savePromptSpecificationAndSendReference",
        requestId: parsed.requestId,
        sessionId: parsed.sessionId,
        data: parsed.data,
        destinationDirectory: parsed.destinationDirectory,
        filename: parsed.filename,
        referenceInstruction: parsed.referenceInstruction,
        pressEnter: parsed.pressEnter,
        bracketedPaste: parsed.bracketedPaste
      };
    case "resize":
      if (typeof parsed.sessionId !== "string") throw new Error("sessionId is required");
      if (!isTerminalSize(parsed.size)) {
        return {
          type: "invalidResize",
          sessionId: parsed.sessionId,
          reason: "valid terminal size is required"
        };
      }
      return {
        type: "resize",
        sessionId: parsed.sessionId,
        size: parsed.size
      };
    case "detachSession":
      if (typeof parsed.sessionId !== "string") throw new Error("sessionId is required");
      return {
        type: "detachSession",
        sessionId: parsed.sessionId
      };
    case "requestSaveAndCloseSession":
      if (typeof parsed.requestId !== "string") throw new Error("requestId is required");
      if (typeof parsed.sessionId !== "string") throw new Error("sessionId is required");
      return {
        type: "requestSaveAndCloseSession",
        requestId: parsed.requestId,
        sessionId: parsed.sessionId
      };
    case "deleteSession":
      if (typeof parsed.requestId !== "string") throw new Error("requestId is required");
      if (typeof parsed.sessionId !== "string") throw new Error("sessionId is required");
      if (parsed.mode !== "delete-card" && parsed.mode !== "save-close-delete") throw new Error("delete mode is required");
      return {
        type: "deleteSession",
        requestId: parsed.requestId,
        sessionId: parsed.sessionId,
        mode: parsed.mode
      };
    case "terminateSession":
      if (typeof parsed.requestId !== "string") throw new Error("requestId is required");
      if (typeof parsed.sessionId !== "string") throw new Error("sessionId is required");
      return {
        type: "terminateSession",
        requestId: parsed.requestId,
        sessionId: parsed.sessionId
      };
    case "clearFailedSessions":
      if (typeof parsed.requestId !== "string") throw new Error("requestId is required");
      return {
        type: "clearFailedSessions",
        requestId: parsed.requestId
      };
    case "clearEndedSessions":
      if (typeof parsed.requestId !== "string") throw new Error("requestId is required");
      return {
        type: "clearEndedSessions",
        requestId: parsed.requestId
      };
    case "forgetResumeMemory":
      if (typeof parsed.requestId !== "string") throw new Error("requestId is required");
      if (typeof parsed.hostId !== "string") throw new Error("hostId is required");
      if (typeof parsed.cwd !== "string") throw new Error("cwd is required");
      if (typeof parsed.sessionName !== "string") throw new Error("sessionName is required");
      return {
        type: "forgetResumeMemory",
        requestId: parsed.requestId,
        hostId: parsed.hostId,
        cwd: parsed.cwd,
        sessionName: parsed.sessionName
      };
    case "listResumeMemory":
      if (typeof parsed.requestId !== "string") throw new Error("requestId is required");
      return {
        type: "listResumeMemory",
        requestId: parsed.requestId
      };
    case "refreshAccountUsage":
      if (typeof parsed.requestId !== "string") throw new Error("requestId is required");
      return {
        type: "refreshAccountUsage",
        requestId: parsed.requestId
      };
    case "clearNotCapturedResumeMemory":
      if (typeof parsed.requestId !== "string") throw new Error("requestId is required");
      return {
        type: "clearNotCapturedResumeMemory",
        requestId: parsed.requestId
      };
    case "ping":
      if (typeof parsed.requestId !== "string") throw new Error("requestId is required");
      return {
        type: "ping",
        requestId: parsed.requestId
      };
    default:
      throw new Error(`Unsupported message type: ${(parsed as { type: string }).type}`);
  }
}

function preflightFailureMessage(result: HostDiagnosticResult): string {
  const failed = result.checks.find((check) => check.status === "fail");
  return failed?.message ?? "Session preflight failed.";
}

function rawToString(raw: RawData | string): string {
  if (typeof raw === "string") return raw;
  if (Array.isArray(raw)) return Buffer.concat(raw).toString("utf8");
  if (raw instanceof ArrayBuffer) return Buffer.from(raw).toString("utf8");
  return raw.toString("utf8");
}
