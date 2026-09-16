import { useEffect, useMemo, useState, type CSSProperties } from "react";
import type { CodexContextStatus, PromptThresholdConfiguration, SessionSummary, SessionUsageSummary, TerminalLayoutConfiguration, TerminalSize } from "@promptopus/shared/protocol";
import type { ConnectionState, SendPromptInput } from "../hooks/useTerminalSocket.js";
import type { PromptSendStatus } from "../hooks/useTerminalSocket.js";
import { TerminalPane } from "./TerminalPane.js";
import { selectFocusedSessionId } from "./terminalPaneState.js";
import { isLiveWorkbenchSession, workbenchSessionCollapseStorageKey } from "./workbenchState.js";

interface Props {
  sessions: SessionSummary[];
  connected: boolean;
  connectionState: ConnectionState;
  onInput(sessionId: string, data: string): void;
  onResize(sessionId: string, size: TerminalSize): void;
  onAttach(sessionId: string, size: TerminalSize): void;
  onDetach(sessionId: string): void;
  onSaveAndClose(sessionId: string): void;
  onSendPrompt(sessionId: string, input: SendPromptInput): void;
  promptThresholds: PromptThresholdConfiguration;
  terminalLayout: TerminalLayoutConfiguration;
  codexContext: CodexContextStatus;
  usageBySessionId: Record<string, SessionUsageSummary>;
  usageStale: boolean;
  promptSendStatuses: Record<string, PromptSendStatus>;
  onDelete(sessionId: string, mode: "delete-card" | "save-close-delete"): void;
  onForgetResume(input: { hostId: string; cwd: string; sessionName: string }): void;
  onTerminate(sessionId: string): void;
  onClearFailedSessions(): void;
  subscribeOutput(sessionId: string, handler: (data: string) => void): () => void;
}

export function TerminalGrid(props: Props) {
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const [fullscreenId, setFullscreenId] = useState<string | null>(null);
  const [showInactive, setShowInactive] = useState(false);
  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(() => new Set());
  const sessionIds = useMemo(() => props.sessions.map((session) => session.id), [props.sessions]);
  const liveSessions = useMemo(() => props.sessions.filter(isLiveWorkbenchSession), [props.sessions]);
  const inactiveSessions = useMemo(() => props.sessions.filter((session) => !isLiveWorkbenchSession(session) && session.status !== "deleted"), [props.sessions]);
  const endedCount = useMemo(() => props.sessions.filter((session) => session.status === "error" || session.status === "exited").length, [props.sessions]);
  const layoutCount = Math.min(liveSessions.length, 6);
  const collapsedSignature = useMemo(() => [...collapsedIds].sort().join(","), [collapsedIds]);
  const layoutVersion = [
    layoutCount,
    liveSessions.map((session) => session.id).join(","),
    inactiveSessions.map((session) => session.id).join(","),
    collapsedSignature,
    fullscreenId ?? "",
    props.terminalLayout.terminalHeight,
    props.terminalLayout.terminalMaxHeight
  ].join("|");

  useEffect(() => {
    setFocusedId((current) => selectFocusedSessionId(current, sessionIds));
    setFullscreenId((current) => current && sessionIds.includes(current) ? current : null);
    if (inactiveSessions.length === 0) setShowInactive(false);
  }, [inactiveSessions.length, sessionIds]);

  useEffect(() => {
    if (!fullscreenId) return;

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setFullscreenId(null);
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [fullscreenId]);

  const terminalLayoutStyle = {
    "--promptopus-terminal-height": props.terminalLayout.terminalHeight,
    "--promptopus-terminal-max-height": props.terminalLayout.terminalMaxHeight
  } as CSSProperties;

  useEffect(() => {
    document.body.classList.toggle("terminal-fullscreen-active", Boolean(fullscreenId));
    return () => document.body.classList.remove("terminal-fullscreen-active");
  }, [fullscreenId]);

  useEffect(() => {
    setCollapsedIds((current) => {
      const next = new Set<string>();
      for (const session of liveSessions) {
        const stored = window.localStorage.getItem(workbenchSessionCollapseStorageKey(session.id));
        if (stored === "true" || (stored === null && current.has(session.id))) next.add(session.id);
      }
      return next;
    });
  }, [liveSessions]);

  useEffect(() => {
    if (!props.terminalLayout.collapseInactiveSessions) return;
    if (liveSessions.length <= 1 || !focusedId) return;

    setCollapsedIds((current) => {
      const next = new Set(current);
      let changed = false;
      for (const session of liveSessions) {
        if (session.id === focusedId) continue;
        const storageKey = workbenchSessionCollapseStorageKey(session.id);
        if (window.localStorage.getItem(storageKey) !== null) continue;
        next.add(session.id);
        changed = true;
      }
      return changed ? next : current;
    });
  }, [focusedId, liveSessions, props.terminalLayout.collapseInactiveSessions]);

  const setSessionCollapsed = (sessionId: string, collapsed: boolean) => {
    setCollapsedIds((current) => {
      const next = new Set(current);
      if (collapsed) next.add(sessionId);
      else next.delete(sessionId);
      window.localStorage.setItem(workbenchSessionCollapseStorageKey(sessionId), String(collapsed));
      return next;
    });
  };

  const renderPane = (session: SessionSummary) => (
    <TerminalPane
      key={session.id}
      session={session}
      connected={props.connected}
      focused={focusedId === session.id}
      fullscreen={fullscreenId === session.id}
      collapsed={collapsedIds.has(session.id)}
      layoutVersion={layoutVersion}
      onFocus={() => setFocusedId(session.id)}
      onToggleCollapsed={() => setSessionCollapsed(session.id, !collapsedIds.has(session.id))}
      onToggleFullscreen={() => {
        setFocusedId(session.id);
        setSessionCollapsed(session.id, false);
        setFullscreenId((current) => current === session.id ? null : session.id);
      }}
      onInput={props.onInput}
      onResize={props.onResize}
      onAttach={props.onAttach}
      onDetach={props.onDetach}
      onSaveAndClose={props.onSaveAndClose}
      onSendPrompt={props.onSendPrompt}
      promptThresholds={props.promptThresholds}
      codexContext={props.codexContext}
      usage={props.usageBySessionId[session.id]}
      usageStale={props.usageStale}
      promptSendStatus={props.promptSendStatuses[session.id] ?? { state: "idle" }}
      onDelete={props.onDelete}
      onForgetResume={props.onForgetResume}
      onTerminate={props.onTerminate}
      subscribeOutput={props.subscribeOutput}
    />
  );

  const inactiveSection = inactiveSessions.length > 0 ? (
    <section className="inactive-sessions" aria-label="Stale, failed, and exited sessions">
      <button
        type="button"
        className="inactive-sessions-trigger"
        onClick={() => setShowInactive((current) => !current)}
        aria-expanded={showInactive}
        aria-controls="inactive-terminal-sessions"
      >
        {inactiveSessions.length} stale/failed/exited session{inactiveSessions.length === 1 ? "" : "s"}
      </button>
      {showInactive ? (
        <div id="inactive-terminal-sessions" className="terminal-grid inactive-session-grid" style={terminalLayoutStyle}>
          {inactiveSessions.map(renderPane)}
        </div>
      ) : null}
    </section>
  ) : null;

  if (liveSessions.length === 0) {
    const socketHint = props.connectionState === "connecting" || props.connectionState === "reconnecting"
      ? " The local terminal socket is reconnecting."
      : props.connectionState === "backend-unavailable"
        ? " Terminal socket unavailable. Backend may be restarting."
        : props.connectionState === "auth-failed"
          ? " Socket authentication failed. Lock/unlock with the current owner token."
          : props.connectionState === "disconnected"
            ? " The terminal socket is disconnected; reconnect before starting."
            : "";

    return (
      <>
        {endedCount > 0 ? (
          <div className="terminal-grid-toolbar" aria-label="Failed and exited session cleanup">
            <span>{endedCount} failed/exited session{endedCount === 1 ? "" : "s"}</span>
            <button type="button" onClick={props.onClearFailedSessions}>Clear failed/exited sessions</button>
          </div>
        ) : null}
        <section className="empty-state" role="status" aria-live="polite">
          <h2>No active sessions</h2>
          <p>Start a session below by selecting an enabled SSH host, remote CWD, and session name.{socketHint}</p>
          <div className="empty-state-grid" aria-label="Session startup requirements">
            <div>
              <strong>Saved hosts</strong>
              <span>Create or enable an SSH host in the setup panels, then select it in Start session.</span>
            </div>
            <div>
              <strong>Remote CWD</strong>
              <span>Use an allowlisted Linux path such as /home/opc or /home/opc/projects.</span>
            </div>
          </div>
        </section>
        {inactiveSection}
      </>
    );
  }

  return (
    <>
      {endedCount > 0 ? (
        <div className="terminal-grid-toolbar" aria-label="Failed and exited session cleanup">
          <span>{endedCount} failed/exited session{endedCount === 1 ? "" : "s"}</span>
          <button type="button" onClick={props.onClearFailedSessions}>Clear failed/exited sessions</button>
        </div>
      ) : null}
      <main className={`terminal-grid live-session-grid live-session-grid-${layoutCount} ${fullscreenId ? "has-fullscreen" : ""}`} style={terminalLayoutStyle} aria-label="Live terminal sessions">
        {liveSessions.map(renderPane)}
      </main>
      {inactiveSection}
    </>
  );
}
