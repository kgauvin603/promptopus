import { useEffect, useMemo, useState } from "react";
import type { SessionSummary, TerminalSize } from "@codex-mux/shared/protocol";
import type { ConnectionState } from "../hooks/useTerminalSocket.js";
import { TerminalPane } from "./TerminalPane.js";
import { selectFocusedSessionId } from "./terminalPaneState.js";
import { isLiveWorkbenchSession } from "./workbenchState.js";

interface Props {
  sessions: SessionSummary[];
  connected: boolean;
  connectionState: ConnectionState;
  onInput(sessionId: string, data: string): void;
  onResize(sessionId: string, size: TerminalSize): void;
  onAttach(sessionId: string, size: TerminalSize): void;
  onDetach(sessionId: string): void;
  onSaveAndClose(sessionId: string): void;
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
  const sessionIds = useMemo(() => props.sessions.map((session) => session.id), [props.sessions]);
  const liveSessions = useMemo(() => props.sessions.filter(isLiveWorkbenchSession), [props.sessions]);
  const inactiveSessions = useMemo(() => props.sessions.filter((session) => !isLiveWorkbenchSession(session) && session.status !== "deleted"), [props.sessions]);
  const endedCount = useMemo(() => props.sessions.filter((session) => session.status === "error" || session.status === "exited").length, [props.sessions]);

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

  useEffect(() => {
    document.body.classList.toggle("terminal-fullscreen-active", Boolean(fullscreenId));
    return () => document.body.classList.remove("terminal-fullscreen-active");
  }, [fullscreenId]);

  const renderPane = (session: SessionSummary) => (
    <TerminalPane
      key={session.id}
      session={session}
      connected={props.connected}
      focused={focusedId === session.id}
      fullscreen={fullscreenId === session.id}
      onFocus={() => setFocusedId(session.id)}
      onToggleFullscreen={() => {
        setFocusedId(session.id);
        setFullscreenId((current) => current === session.id ? null : session.id);
      }}
      onInput={props.onInput}
      onResize={props.onResize}
      onAttach={props.onAttach}
      onDetach={props.onDetach}
      onSaveAndClose={props.onSaveAndClose}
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
        <div id="inactive-terminal-sessions" className="terminal-grid inactive-session-grid">
          {inactiveSessions.map(renderPane)}
        </div>
      ) : null}
    </section>
  ) : null;

  if (liveSessions.length === 0) {
    const socketHint = props.connectionState === "connecting"
      ? " The local terminal socket is reconnecting."
      : props.connectionState === "error" || props.connectionState === "disconnected"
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

  const layoutCount = Math.min(liveSessions.length, 6);

  return (
    <>
      {endedCount > 0 ? (
        <div className="terminal-grid-toolbar" aria-label="Failed and exited session cleanup">
          <span>{endedCount} failed/exited session{endedCount === 1 ? "" : "s"}</span>
          <button type="button" onClick={props.onClearFailedSessions}>Clear failed/exited sessions</button>
        </div>
      ) : null}
      <main className={`terminal-grid live-session-grid live-session-grid-${layoutCount} ${fullscreenId ? "has-fullscreen" : ""}`} aria-label="Live terminal sessions">
        {liveSessions.map(renderPane)}
      </main>
      {inactiveSection}
    </>
  );
}
