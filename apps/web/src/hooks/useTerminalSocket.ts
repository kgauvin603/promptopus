import { useCallback, useEffect, useRef, useState } from "react";
import {
  isTerminalSize,
  type ClientToServerMessage,
  type CodexResumeMemory,
  type HostDiagnosticResult,
  type HostSummary,
  type ServerToClientMessage,
  type SessionSummary,
  type TerminalSize
} from "@codex-mux/shared/protocol";

type OutputHandler = (data: string) => void;
export type ConnectionState = "idle" | "connecting" | "connected" | "disconnected" | "error";

const INITIAL_RECONNECT_DELAY_MS = 500;
const MAX_RECONNECT_DELAY_MS = 5_000;
const DEFAULT_MAX_LIVE_SESSIONS = 6;
export const RECONNECTING_ERROR = "WebSocket disconnected; retrying...";

export interface CreateSessionInput {
  hostId: string;
  cwd: string;
  name?: string;
  size: TerminalSize;
}

export interface CreateSessionOptions {
  skipPreflight?: boolean;
  resumeMode?: "auto" | "fresh";
}

export interface PreflightFailure {
  requestId: string;
  input: CreateSessionInput;
  message: string;
  result: HostDiagnosticResult;
}

export function useTerminalSocket(token: string | null) {
  const wsRef = useRef<WebSocket | null>(null);
  const attachedSessionIds = useRef(new Set<string>());
  const outputHandlers = useRef(new Map<string, Set<OutputHandler>>());
  const outputBacklog = useRef(new Map<string, string[]>());
  const pendingCreates = useRef(new Map<string, CreateSessionInput>());
  const previousToken = useRef<string | null>(null);
  const [connected, setConnected] = useState(false);
  const [connectionState, setConnectionState] = useState<ConnectionState>("idle");
  const [hosts, setHosts] = useState<HostSummary[]>([]);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [resumeMemory, setResumeMemory] = useState<CodexResumeMemory[]>([]);
  const [maxLiveSessions, setMaxLiveSessions] = useState(DEFAULT_MAX_LIVE_SESSIONS);
  const [lastError, setLastError] = useState<string | null>(null);
  const [preflightFailure, setPreflightFailure] = useState<PreflightFailure | null>(null);
  const [connectionAttempt, setConnectionAttempt] = useState(0);

  const upsertSession = useCallback((session: SessionSummary) => {
    setSessions((current) => {
      const existing = current.findIndex((item) => item.id === session.id);
      if (existing === -1) return [...current, session];
      const next = [...current];
      next[existing] = session;
      return next;
    });
  }, []);

  const upsertResumeMemory = useCallback((memory: CodexResumeMemory) => {
    setResumeMemory((current) => {
      const visible = memory.status !== "forgotten";
      const existing = current.findIndex((item) => item.id === memory.id);
      if (!visible) return existing === -1 ? current : current.filter((item) => item.id !== memory.id);
      if (existing === -1) return [memory, ...current];
      const next = [...current];
      next[existing] = memory;
      return next;
    });
  }, []);

  useEffect(() => {
    if (!token) {
      previousToken.current = null;
      wsRef.current = null;
      attachedSessionIds.current.clear();
      outputBacklog.current.clear();
      pendingCreates.current.clear();
      setConnected(false);
      setConnectionState("idle");
      setHosts([]);
      setSessions([]);
      setResumeMemory([]);
      setMaxLiveSessions(DEFAULT_MAX_LIVE_SESSIONS);
      setLastError(null);
      setPreflightFailure(null);
      return;
    }

    const activeToken = token;
    const tokenChanged = previousToken.current !== activeToken;
    previousToken.current = activeToken;
    if (tokenChanged) {
      attachedSessionIds.current.clear();
      outputBacklog.current.clear();
      pendingCreates.current.clear();
      setHosts([]);
      setSessions([]);
      setResumeMemory([]);
      setMaxLiveSessions(DEFAULT_MAX_LIVE_SESSIONS);
      setPreflightFailure(null);
    }

    let disposed = false;
    let reconnectDelayMs = INITIAL_RECONNECT_DELAY_MS;
    let retryTimerId: number | null = null;

    function clearRetryTimer() {
      if (retryTimerId === null) return;
      window.clearTimeout(retryTimerId);
      retryTimerId = null;
    }

    function scheduleReconnect() {
      if (disposed || retryTimerId !== null) return;
      setLastError(RECONNECTING_ERROR);
      const delayMs = reconnectDelayMs;
      retryTimerId = window.setTimeout(() => {
        retryTimerId = null;
        connect();
      }, delayMs);
      reconnectDelayMs = Math.min(reconnectDelayMs * 2, MAX_RECONNECT_DELAY_MS);
    }

    function connect() {
      if (disposed) return;
      const existingSocket = wsRef.current;
      if (existingSocket && isActiveSocket(existingSocket)) return;

      clearRetryTimer();
      const ws = new WebSocket(terminalSocketUrl(activeToken), ["codex-mux"]);
      wsRef.current = ws;
      attachedSessionIds.current.clear();
      setConnected(false);
      setConnectionState("connecting");

      const isCurrentSocket = () => wsRef.current === ws && !disposed;

      ws.addEventListener("open", () => {
        if (!isCurrentSocket()) return;
        reconnectDelayMs = INITIAL_RECONNECT_DELAY_MS;
        setConnected(true);
        setConnectionState("connected");
        setLastError(null);
      });
      ws.addEventListener("close", () => {
        if (!isCurrentSocket()) return;
        wsRef.current = null;
        attachedSessionIds.current.clear();
        setConnected(false);
        setConnectionState("disconnected");
        scheduleReconnect();
      });
      ws.addEventListener("error", () => {
        if (!isCurrentSocket()) return;
        setConnected(false);
        setConnectionState("error");
        scheduleReconnect();
        if (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN) {
          ws.close();
        }
      });
      ws.addEventListener("message", (event) => {
        if (!isCurrentSocket()) return;

        let message: ServerToClientMessage;
        try {
          message = JSON.parse(event.data as string) as ServerToClientMessage;
        } catch {
          setLastError("Received an invalid WebSocket message");
          return;
        }

        switch (message.type) {
          case "hello":
            setHosts(message.hosts);
            setSessions(message.sessions);
            setResumeMemory(message.resumeMemory);
            setMaxLiveSessions(Number.isInteger(message.maxLiveSessions) ? message.maxLiveSessions : DEFAULT_MAX_LIVE_SESSIONS);
            break;
          case "sessionCreated":
            attachedSessionIds.current.add(message.session.id);
            pendingCreates.current.delete(message.requestId);
            setPreflightFailure((current) => current?.requestId === message.requestId ? null : current);
            upsertSession(message.session);
            break;
          case "sessionUpdated":
            upsertSession(message.session);
            break;
          case "output": {
            const handlers = outputHandlers.current.get(message.sessionId);
            if (handlers && handlers.size > 0) {
              handlers.forEach((handler) => handler(message.data));
            } else {
              const backlog = outputBacklog.current.get(message.sessionId) ?? [];
              backlog.push(message.data);
              outputBacklog.current.set(message.sessionId, backlog.slice(-200));
            }
            break;
          }
          case "sessionClosed":
            attachedSessionIds.current.delete(message.sessionId);
            setSessions((current) => current.map((session) => session.id === message.sessionId
              ? {
                  ...session,
                  status: "exited",
                  updatedAt: new Date().toISOString(),
                  ...(message.exitCode === undefined ? {} : { exitCode: message.exitCode }),
                  ...(message.exitSignal === undefined ? {} : { exitSignal: message.exitSignal })
                }
              : session));
            break;
          case "sessionsCleared": {
            const removed = new Set(message.sessionIds);
            for (const sessionId of removed) {
              attachedSessionIds.current.delete(sessionId);
              outputBacklog.current.delete(sessionId);
            }
            setSessions((current) => current.filter((session) => !removed.has(session.id)));
            break;
          }
          case "sessionDeleted":
            attachedSessionIds.current.delete(message.sessionId);
            outputBacklog.current.delete(message.sessionId);
            setSessions((current) => current.filter((session) => session.id !== message.sessionId));
            break;
          case "saveAndCloseResult":
            if (!message.ok) setLastError(message.message);
            if (message.memory) upsertResumeMemory(message.memory);
            break;
          case "resumeMemoryUpdated":
            upsertResumeMemory(message.memory);
            break;
          case "resumeMemoryList":
            setResumeMemory(message.memory);
            break;
          case "error":
            if (isTransientResizeValidationError(message)) break;
            if (message.code === "preflight_failed" && message.requestId && message.preflight) {
              const input = pendingCreates.current.get(message.requestId);
              pendingCreates.current.delete(message.requestId);
              if (input) {
                setPreflightFailure({
                  requestId: message.requestId,
                  input,
                  message: message.message,
                  result: message.preflight
                });
              }
            }
            setLastError(message.message);
            break;
          case "pong":
            break;
        }
      });
    }

    connect();

    return () => {
      disposed = true;
      clearRetryTimer();
      const ws = wsRef.current;
      if (ws) {
        wsRef.current = null;
        ws.close();
      }
    };
  }, [connectionAttempt, token, upsertResumeMemory, upsertSession]);

  const send = useCallback((message: ClientToServerMessage) => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      setLastError("WebSocket is not connected");
      return false;
    }
    ws.send(JSON.stringify(message));
    return true;
  }, []);

  const createSession = useCallback((input: CreateSessionInput, options?: CreateSessionOptions) => {
    if (!isTerminalSize(input.size)) {
      setLastError("Cannot start session: valid terminal size is required");
      return;
    }

    const requestId = crypto.randomUUID();
    pendingCreates.current.set(requestId, input);
    const sent = send({
      type: "createSession",
      requestId,
      hostId: input.hostId,
      cwd: input.cwd,
      ...(input.name === undefined ? {} : { name: input.name }),
      size: input.size,
      ...(options?.skipPreflight === undefined ? {} : { skipPreflight: options.skipPreflight }),
      ...(options?.resumeMode === undefined ? {} : { resumeMode: options.resumeMode })
    });
    if (!sent) pendingCreates.current.delete(requestId);
  }, [send]);

  const attachSession = useCallback((sessionId: string, size: TerminalSize) => {
    if (!isTerminalSize(size)) {
      setLastError("Cannot attach session: valid terminal size is required");
      return;
    }

    if (attachedSessionIds.current.has(sessionId)) {
      send({ type: "resize", sessionId, size });
      return;
    }

    if (send({ type: "attachSession", requestId: crypto.randomUUID(), sessionId, size })) {
      attachedSessionIds.current.add(sessionId);
    }
  }, [send]);

  const detachSession = useCallback((sessionId: string) => {
    if (!attachedSessionIds.current.has(sessionId)) return;
    if (send({ type: "detachSession", sessionId })) {
      attachedSessionIds.current.delete(sessionId);
      setSessions((current) => current.map((session) => session.id === sessionId && session.status !== "exited"
        ? { ...session, status: "detached", updatedAt: new Date().toISOString() }
        : session));
    }
  }, [send]);

  const saveAndCloseSession = useCallback((sessionId: string) => {
    send({ type: "requestSaveAndCloseSession", requestId: crypto.randomUUID(), sessionId });
  }, [send]);

  const deleteSession = useCallback((sessionId: string, mode: "delete-card" | "save-close-delete") => {
    if (send({ type: "deleteSession", requestId: crypto.randomUUID(), sessionId, mode })) {
      if (mode === "delete-card") {
        attachedSessionIds.current.delete(sessionId);
        outputBacklog.current.delete(sessionId);
      }
    }
  }, [send]);

  const forgetResumeMemory = useCallback((input: { hostId: string; cwd: string; sessionName: string }) => {
    send({
      type: "forgetResumeMemory",
      requestId: crypto.randomUUID(),
      hostId: input.hostId,
      cwd: input.cwd,
      sessionName: input.sessionName
    });
  }, [send]);

  const writeInput = useCallback((sessionId: string, data: string) => {
    send({ type: "input", sessionId, data });
  }, [send]);

  const resize = useCallback((sessionId: string, size: TerminalSize) => {
    if (!isTerminalSize(size)) return;
    send({ type: "resize", sessionId, size });
  }, [send]);

  const terminate = useCallback((sessionId: string) => {
    if (send({ type: "terminateSession", requestId: crypto.randomUUID(), sessionId })) {
      attachedSessionIds.current.delete(sessionId);
    }
  }, [send]);

  const clearFailedSessions = useCallback(() => {
    send({ type: "clearEndedSessions", requestId: crypto.randomUUID() });
  }, [send]);

  const clearNotCapturedResumeMemory = useCallback(() => {
    send({ type: "clearNotCapturedResumeMemory", requestId: crypto.randomUUID() });
  }, [send]);

  const clearPreflightFailure = useCallback(() => {
    setPreflightFailure(null);
  }, []);

  const reconnect = useCallback(() => {
    attachedSessionIds.current.clear();
    setLastError(null);
    setPreflightFailure(null);
    setConnectionState("connecting");
    setConnected(false);
    setConnectionAttempt((attempt) => attempt + 1);
  }, []);

  const subscribeOutput = useCallback((sessionId: string, handler: OutputHandler) => {
    const handlers = outputHandlers.current.get(sessionId) ?? new Set<OutputHandler>();
    handlers.add(handler);
    outputHandlers.current.set(sessionId, handlers);
    const backlog = outputBacklog.current.get(sessionId);
    if (backlog) {
      backlog.forEach((data) => handler(data));
      outputBacklog.current.delete(sessionId);
    }
    return () => {
      handlers.delete(handler);
      if (handlers.size === 0) outputHandlers.current.delete(sessionId);
    };
  }, []);

  return {
    connected,
    connectionState,
    hosts,
    sessions,
    resumeMemory,
    maxLiveSessions,
    lastError,
    preflightFailure,
    reconnect,
    createSession,
    attachSession,
    detachSession,
    saveAndCloseSession,
    deleteSession,
    forgetResumeMemory,
    writeInput,
    resize,
    terminate,
    clearFailedSessions,
    clearNotCapturedResumeMemory,
    clearPreflightFailure,
    subscribeOutput
  };
}

function terminalSocketUrl(token: string): string {
  const protocol = window.location.protocol === "https:" ? "wss" : "ws";
  return `${protocol}://${window.location.host}/ws/terminal?token=${encodeURIComponent(token)}`;
}

function isActiveSocket(ws: WebSocket): boolean {
  return ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN;
}

function isTransientResizeValidationError(message: Extract<ServerToClientMessage, { type: "error" }>): boolean {
  return message.code === "bad_request" && message.message === "valid terminal size is required";
}
