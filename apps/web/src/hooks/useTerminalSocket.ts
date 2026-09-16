import { useCallback, useEffect, useRef, useState } from "react";
import {
  isTerminalSize,
  type ClientToServerMessage,
  type CodexContextStatus,
  type CodexResumeMemory,
  type HostDiagnosticResult,
  type HostSummary,
  type LocalProjectSummary,
  type PromptThresholdConfiguration,
  type SavedSpecificationSummary,
  type ServerToClientMessage,
  type SessionSummary,
  type SshKeySummary,
  type TerminalLayoutConfiguration,
  type TerminalSize,
  type UsageMetricsSnapshot
} from "@promptopus/shared/protocol";
import { fetchHosts, fetchLocalProjects, fetchResumeMemory, fetchSshKeys, RestApiError } from "../api/client.js";
import { DEFAULT_CODEX_CONTEXT_STATUS, DEFAULT_PROMPT_THRESHOLDS } from "../prompt/promptSafety.js";

type OutputHandler = (data: string) => void;
export type ConnectionState = "idle" | "connecting" | "connected" | "reconnecting" | "auth-failed" | "backend-unavailable" | "disconnected";
export type PromptSendStatus =
  | { state: "idle" }
  | { state: "sending"; sentBytes: number; totalBytes: number }
  | { state: "success"; message: string; sentBytes: number; totalBytes: number; savedSpecification?: SavedSpecificationSummary }
  | { state: "error"; message: string; sentBytes: number; totalBytes: number; savedSpecification?: SavedSpecificationSummary };

const INITIAL_RECONNECT_DELAY_MS = 500;
const MAX_RECONNECT_DELAY_MS = 5_000;
const DEFAULT_MAX_LIVE_SESSIONS = 6;
const DEFAULT_USAGE_METRICS: UsageMetricsSnapshot = {
  sessions: {},
  account: {
    state: "unavailable",
    label: "Unavailable",
    message: "Structured Codex account usage telemetry is unavailable.",
    source: "codex-app-server"
  },
  configuration: {
    enabled: true,
    accountUsageRefreshMinutes: 10,
    telemetryMethods: {
      threadTokenUsageUpdated: true,
      turnCompleted: true,
      accountUsageRead: true
    }
  }
};
export const DEFAULT_TERMINAL_LAYOUT: TerminalLayoutConfiguration = {
  terminalHeight: "60vh",
  terminalMaxHeight: "760px",
  collapseInactiveSessions: true
};
export const RECONNECTING_ERROR = "WebSocket disconnected; retrying...";
export const SOCKET_AUTH_FAILED_MESSAGE = "Socket authentication failed. Lock/unlock with the current owner token.";
export const SOCKET_BACKEND_UNAVAILABLE_MESSAGE = "Terminal socket unavailable. Backend may be restarting.";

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

export interface SendPromptInput {
  data: string;
  pressEnter: boolean;
  bracketedPaste: boolean;
  saveToProject?: {
    destinationDirectory: string;
    filename: string;
    referenceInstruction: string;
  };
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
  const pendingPromptSessions = useRef(new Map<string, string>());
  const previousToken = useRef<string | null>(null);
  const authFailedRef = useRef(false);
  const [connected, setConnected] = useState(false);
  const [connectionState, setConnectionState] = useState<ConnectionState>("idle");
  const [hosts, setHosts] = useState<HostSummary[]>([]);
  const [sshKeys, setSshKeys] = useState<SshKeySummary[]>([]);
  const [localProjects, setLocalProjects] = useState<LocalProjectSummary[]>([]);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [resumeMemory, setResumeMemory] = useState<CodexResumeMemory[]>([]);
  const [maxLiveSessions, setMaxLiveSessions] = useState(DEFAULT_MAX_LIVE_SESSIONS);
  const [terminalLayout, setTerminalLayout] = useState<TerminalLayoutConfiguration>(DEFAULT_TERMINAL_LAYOUT);
  const [promptThresholds, setPromptThresholds] = useState<PromptThresholdConfiguration>(DEFAULT_PROMPT_THRESHOLDS);
  const [codexContext, setCodexContext] = useState<CodexContextStatus>(DEFAULT_CODEX_CONTEXT_STATUS);
  const [usageMetrics, setUsageMetrics] = useState<UsageMetricsSnapshot>(DEFAULT_USAGE_METRICS);
  const [lastError, setLastError] = useState<string | null>(null);
  const [setupError, setSetupError] = useState<string | null>(null);
  const [setupLoading, setSetupLoading] = useState(false);
  const [preflightFailure, setPreflightFailure] = useState<PreflightFailure | null>(null);
  const [promptSendStatuses, setPromptSendStatuses] = useState<Record<string, PromptSendStatus>>({});
  const [connectionAttempt, setConnectionAttempt] = useState(0);
  const [setupAttempt, setSetupAttempt] = useState(0);
  const setupToken = useRef<string | null>(null);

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

  const send = useCallback((message: ClientToServerMessage) => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      setLastError("WebSocket is not connected");
      return false;
    }
    ws.send(JSON.stringify(message));
    return true;
  }, []);

  useEffect(() => {
    if (!token) {
      setupToken.current = null;
      authFailedRef.current = false;
      setHosts([]);
      setSshKeys([]);
      setLocalProjects([]);
      setResumeMemory([]);
      setSetupError(null);
      setSetupLoading(false);
      return;
    }

    const activeToken = token;
    const tokenChanged = setupToken.current !== activeToken;
    setupToken.current = activeToken;
    if (tokenChanged) {
      authFailedRef.current = false;
      setHosts([]);
      setSshKeys([]);
      setLocalProjects([]);
      setResumeMemory([]);
    }

    let cancelled = false;
    setSetupLoading(true);
    setSetupError(null);

    void (async () => {
      try {
        const nextHosts = await fetchHosts(activeToken);
        if (cancelled) return;
        setHosts(nextHosts);

        const [keysResult, projectsResult, memoryResult] = await Promise.allSettled([
          fetchSshKeys(activeToken),
          fetchLocalProjects(activeToken),
          fetchResumeMemory(activeToken)
        ]);
        if (cancelled) return;

        const errors: string[] = [];
        if (keysResult.status === "fulfilled") setSshKeys(keysResult.value);
        else errors.push(`REST /api/ssh-keys failed: ${errorMessage(keysResult.reason)}`);

        if (projectsResult.status === "fulfilled") setLocalProjects(projectsResult.value);
        else if (!(projectsResult.reason instanceof RestApiError && projectsResult.reason.status === 404)) {
          errors.push(`REST /api/local-projects failed: ${errorMessage(projectsResult.reason)}`);
        }

        if (memoryResult.status === "fulfilled") setResumeMemory(memoryResult.value);
        else if (!(memoryResult.reason instanceof RestApiError && memoryResult.reason.status === 404)) {
          errors.push(`REST /api/resume-memory failed: ${errorMessage(memoryResult.reason)}`);
        }

        setSetupError(errors.length > 0 ? errors.join(" ") : null);
      } catch (error) {
        if (cancelled) return;
        const message = `REST /api/hosts failed: ${errorMessage(error)}`;
        setSetupError(message);
        if (error instanceof RestApiError && error.status === 401) {
          authFailedRef.current = true;
          setConnected(false);
          setConnectionState("auth-failed");
          setLastError(SOCKET_AUTH_FAILED_MESSAGE);
        }
      } finally {
        if (!cancelled) setSetupLoading(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [setupAttempt, token]);

  useEffect(() => {
    if (!token) {
      previousToken.current = null;
      wsRef.current = null;
      attachedSessionIds.current.clear();
      outputBacklog.current.clear();
      pendingCreates.current.clear();
      pendingPromptSessions.current.clear();
      setConnected(false);
      setConnectionState("idle");
      setSessions([]);
      setMaxLiveSessions(DEFAULT_MAX_LIVE_SESSIONS);
      setPromptThresholds(DEFAULT_PROMPT_THRESHOLDS);
      setCodexContext(DEFAULT_CODEX_CONTEXT_STATUS);
      setUsageMetrics(DEFAULT_USAGE_METRICS);
      setLastError(null);
      setPreflightFailure(null);
      setPromptSendStatuses({});
      return;
    }

    const activeToken = token;
    const tokenChanged = previousToken.current !== activeToken;
    previousToken.current = activeToken;
    if (tokenChanged) {
      authFailedRef.current = false;
      attachedSessionIds.current.clear();
      outputBacklog.current.clear();
      pendingCreates.current.clear();
      pendingPromptSessions.current.clear();
      setSessions([]);
      setMaxLiveSessions(DEFAULT_MAX_LIVE_SESSIONS);
      setPromptThresholds(DEFAULT_PROMPT_THRESHOLDS);
      setCodexContext(DEFAULT_CODEX_CONTEXT_STATUS);
      setUsageMetrics(DEFAULT_USAGE_METRICS);
      setPreflightFailure(null);
      setPromptSendStatuses({});
    }

    let disposed = false;
    let hadSocketError = false;
    let reconnectDelayMs = INITIAL_RECONNECT_DELAY_MS;
    let retryTimerId: number | null = null;

    function clearRetryTimer() {
      if (retryTimerId === null) return;
      window.clearTimeout(retryTimerId);
      retryTimerId = null;
    }

    function scheduleReconnect(message = RECONNECTING_ERROR) {
      if (disposed || retryTimerId !== null) return;
      setLastError(message);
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
        hadSocketError = false;
        setConnected(true);
        setConnectionState("connected");
        setLastError(null);
      });
      ws.addEventListener("close", () => {
        if (!isCurrentSocket()) return;
        wsRef.current = null;
        attachedSessionIds.current.clear();
        setConnected(false);
        if (authFailedRef.current) {
          setConnectionState("auth-failed");
          scheduleReconnect(SOCKET_AUTH_FAILED_MESSAGE);
        } else {
          setConnectionState(hadSocketError ? "backend-unavailable" : "reconnecting");
          scheduleReconnect(hadSocketError ? SOCKET_BACKEND_UNAVAILABLE_MESSAGE : RECONNECTING_ERROR);
        }
      });
      ws.addEventListener("error", () => {
        if (!isCurrentSocket()) return;
        hadSocketError = true;
        setConnected(false);
        setConnectionState(ws.readyState === WebSocket.CONNECTING ? "backend-unavailable" : "disconnected");
        scheduleReconnect(SOCKET_BACKEND_UNAVAILABLE_MESSAGE);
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
            setSessions(message.sessions);
            setResumeMemory(message.resumeMemory);
            setMaxLiveSessions(Number.isInteger(message.maxLiveSessions) ? message.maxLiveSessions : DEFAULT_MAX_LIVE_SESSIONS);
            setTerminalLayout(message.terminalLayout ?? DEFAULT_TERMINAL_LAYOUT);
            setPromptThresholds(message.promptThresholds ?? DEFAULT_PROMPT_THRESHOLDS);
            setCodexContext(message.codexContext ?? DEFAULT_CODEX_CONTEXT_STATUS);
            setUsageMetrics(message.usageMetrics ?? DEFAULT_USAGE_METRICS);
            send({ type: "refreshAccountUsage", requestId: crypto.randomUUID() });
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
          case "promptSendProgress":
            setPromptSendStatuses((current) => ({
              ...current,
              [message.sessionId]: {
                state: "sending",
                sentBytes: message.sentBytes,
                totalBytes: message.totalBytes
              }
            }));
            break;
          case "promptSendResult": {
            pendingPromptSessions.current.delete(message.requestId);
            setPromptSendStatuses((current) => {
              const previous = current[message.sessionId];
              const sentBytes = previous && "sentBytes" in previous ? previous.sentBytes : 0;
              const totalBytes = previous && "totalBytes" in previous ? previous.totalBytes : 0;
              return {
                ...current,
                [message.sessionId]: {
                  state: message.ok ? "success" : "error",
                  message: message.message,
                  sentBytes: message.ok ? totalBytes : sentBytes,
                  totalBytes,
                  ...(message.savedSpecification ? { savedSpecification: message.savedSpecification } : {})
                }
              };
            });
            if (!message.ok) setLastError(message.message);
            break;
          }
          case "resumeMemoryUpdated":
            upsertResumeMemory(message.memory);
            break;
          case "resumeMemoryList":
            setResumeMemory(message.memory);
            break;
          case "usageMetricsUpdated":
            setUsageMetrics(message.usageMetrics);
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
  }, [connectionAttempt, send, token, upsertResumeMemory, upsertSession]);

  useEffect(() => {
    if (!token || !connected || !usageMetrics.configuration.enabled) return;
    const minutes = usageMetrics.configuration.accountUsageRefreshMinutes;
    const intervalMs = Math.max(1, minutes) * 60_000;
    const interval = window.setInterval(() => {
      send({ type: "refreshAccountUsage", requestId: crypto.randomUUID() });
    }, intervalMs);
    return () => window.clearInterval(interval);
  }, [connected, send, token, usageMetrics.configuration.accountUsageRefreshMinutes, usageMetrics.configuration.enabled]);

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

  const sendPrompt = useCallback((sessionId: string, input: SendPromptInput) => {
    const deliveredData = input.saveToProject ? input.saveToProject.referenceInstruction : input.data;
    const totalBytes = new TextEncoder().encode(deliveredData.replace(/\r\n?/g, "\n")).byteLength;
    const requestId = crypto.randomUUID();
    pendingPromptSessions.current.set(requestId, sessionId);
    setPromptSendStatuses((current) => ({
      ...current,
      [sessionId]: { state: "sending", sentBytes: 0, totalBytes }
    }));
    const sent = input.saveToProject
      ? send({
          type: "savePromptSpecificationAndSendReference",
          requestId,
          sessionId,
          data: input.data,
          destinationDirectory: input.saveToProject.destinationDirectory,
          filename: input.saveToProject.filename,
          referenceInstruction: input.saveToProject.referenceInstruction,
          pressEnter: input.pressEnter,
          bracketedPaste: input.bracketedPaste
        })
      : send({
          type: "sendPrompt",
          requestId,
          sessionId,
          data: input.data,
          pressEnter: input.pressEnter,
          bracketedPaste: input.bracketedPaste
        });
    if (!sent) {
      pendingPromptSessions.current.delete(requestId);
      setPromptSendStatuses((current) => ({
        ...current,
        [sessionId]: { state: "error", message: "WebSocket is not connected", sentBytes: 0, totalBytes }
      }));
    }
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

  const refreshAccountUsage = useCallback(() => {
    send({ type: "refreshAccountUsage", requestId: crypto.randomUUID() });
  }, [send]);

  const clearPreflightFailure = useCallback(() => {
    setPreflightFailure(null);
  }, []);

  const reconnect = useCallback(() => {
    attachedSessionIds.current.clear();
    setLastError(null);
    setSetupError(null);
    setPreflightFailure(null);
    setConnectionState("connecting");
    setConnected(false);
    setConnectionAttempt((attempt) => attempt + 1);
    setSetupAttempt((attempt) => attempt + 1);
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
    sshKeys,
    localProjects,
    sessions,
    resumeMemory,
    maxLiveSessions,
    terminalLayout,
    promptThresholds,
    codexContext,
    usageMetrics,
    lastError,
    setupError,
    setupLoading,
    preflightFailure,
    reconnect,
    createSession,
    attachSession,
    detachSession,
    saveAndCloseSession,
    sendPrompt,
    promptSendStatuses,
    deleteSession,
    forgetResumeMemory,
    writeInput,
    resize,
    terminate,
    clearFailedSessions,
    clearNotCapturedResumeMemory,
    refreshAccountUsage,
    clearPreflightFailure,
    subscribeOutput
  };
}

export function terminalSocketUrl(token: string, location: Pick<Location, "protocol" | "host"> = window.location): string {
  const protocol = location.protocol === "https:" ? "wss" : "ws";
  return `${protocol}://${location.host}/ws/terminal?token=${encodeURIComponent(token)}`;
}

function isActiveSocket(ws: WebSocket): boolean {
  return ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN;
}

function isTransientResizeValidationError(message: Extract<ServerToClientMessage, { type: "error" }>): boolean {
  return message.code === "bad_request" && message.message === "valid terminal size is required";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
