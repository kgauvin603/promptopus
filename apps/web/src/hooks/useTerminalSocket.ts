import { useCallback, useEffect, useRef, useState } from "react";
import {
  isTerminalSize,
  type ClientToServerMessage,
  type HostSummary,
  type ServerToClientMessage,
  type SessionSummary,
  type TerminalSize
} from "@codex-mux/shared/protocol";

type OutputHandler = (data: string) => void;
export type ConnectionState = "idle" | "connecting" | "connected" | "disconnected" | "error";

const INITIAL_RECONNECT_DELAY_MS = 500;
const MAX_RECONNECT_DELAY_MS = 5_000;
export const RECONNECTING_ERROR = "WebSocket disconnected; retrying...";

export interface CreateSessionInput {
  hostId: string;
  cwd: string;
  name?: string;
  size: TerminalSize;
}

export function useTerminalSocket(token: string | null) {
  const wsRef = useRef<WebSocket | null>(null);
  const attachedSessionIds = useRef(new Set<string>());
  const outputHandlers = useRef(new Map<string, Set<OutputHandler>>());
  const outputBacklog = useRef(new Map<string, string[]>());
  const previousToken = useRef<string | null>(null);
  const [connected, setConnected] = useState(false);
  const [connectionState, setConnectionState] = useState<ConnectionState>("idle");
  const [hosts, setHosts] = useState<HostSummary[]>([]);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [lastError, setLastError] = useState<string | null>(null);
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

  useEffect(() => {
    if (!token) {
      previousToken.current = null;
      wsRef.current = null;
      attachedSessionIds.current.clear();
      outputBacklog.current.clear();
      setConnected(false);
      setConnectionState("idle");
      setHosts([]);
      setSessions([]);
      setLastError(null);
      return;
    }

    const activeToken = token;
    const tokenChanged = previousToken.current !== activeToken;
    previousToken.current = activeToken;
    if (tokenChanged) {
      attachedSessionIds.current.clear();
      outputBacklog.current.clear();
      setHosts([]);
      setSessions([]);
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
            break;
          case "sessionCreated":
            attachedSessionIds.current.add(message.session.id);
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
          case "error":
            if (isTransientResizeValidationError(message)) break;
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
  }, [connectionAttempt, token, upsertSession]);

  const send = useCallback((message: ClientToServerMessage) => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      setLastError("WebSocket is not connected");
      return false;
    }
    ws.send(JSON.stringify(message));
    return true;
  }, []);

  const createSession = useCallback((input: CreateSessionInput) => {
    if (!isTerminalSize(input.size)) {
      setLastError("Cannot start session: valid terminal size is required");
      return;
    }

    send({
      type: "createSession",
      requestId: crypto.randomUUID(),
      hostId: input.hostId,
      cwd: input.cwd,
      ...(input.name === undefined ? {} : { name: input.name }),
      size: input.size
    });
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

  const reconnect = useCallback(() => {
    attachedSessionIds.current.clear();
    setLastError(null);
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
    lastError,
    reconnect,
    createSession,
    attachSession,
    detachSession,
    writeInput,
    resize,
    terminate,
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
