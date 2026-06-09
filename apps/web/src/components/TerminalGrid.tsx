import { useEffect, useMemo, useState } from "react";
import type { SessionSummary, TerminalSize } from "@codex-mux/shared/protocol";
import type { ConnectionState } from "../hooks/useTerminalSocket.js";
import { TerminalPane } from "./TerminalPane.js";
import { selectFocusedSessionId } from "./terminalPaneState.js";

interface Props {
  sessions: SessionSummary[];
  connected: boolean;
  connectionState: ConnectionState;
  onInput(sessionId: string, data: string): void;
  onResize(sessionId: string, size: TerminalSize): void;
  onAttach(sessionId: string, size: TerminalSize): void;
  onDetach(sessionId: string): void;
  onTerminate(sessionId: string): void;
  subscribeOutput(sessionId: string, handler: (data: string) => void): () => void;
}

export function TerminalGrid(props: Props) {
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const [fullscreenId, setFullscreenId] = useState<string | null>(null);
  const sessionIds = useMemo(() => props.sessions.map((session) => session.id), [props.sessions]);

  useEffect(() => {
    setFocusedId((current) => selectFocusedSessionId(current, sessionIds));
    setFullscreenId((current) => current && sessionIds.includes(current) ? current : null);
  }, [sessionIds]);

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

  if (props.sessions.length === 0) {
    const emptyTitle = props.connectionState === "connecting"
      ? "Connecting to terminal socket"
      : props.connectionState === "error" || props.connectionState === "disconnected"
        ? "No active socket connection"
        : "No sessions yet";
    const emptyCopy = props.connectionState === "connecting"
      ? "Session controls stay ready while the browser waits for the local backend."
      : props.connectionState === "error" || props.connectionState === "disconnected"
        ? "Confirm the backend is running, then use Reconnect."
        : "Use the Mock Local host for a UI smoke test. For a real session, add an enabled SSH host in config/hosts.local.json and start from its allowlisted project directory.";

    return (
      <section className="empty-state" role="status" aria-live="polite">
        <h2>{emptyTitle}</h2>
        <p>{emptyCopy}</p>
        <div className="empty-state-grid" aria-label="Session startup options">
          <div>
            <strong>Mock session</strong>
            <span>Select the mock host and start a session without opening SSH.</span>
          </div>
          <div>
            <strong>Real SSH session</strong>
            <span>Enable a server-side host ID, choose an allowed cwd, then attach to the tmux-backed Codex terminal.</span>
          </div>
        </div>
      </section>
    );
  }

  return (
    <main className={`terminal-grid ${fullscreenId ? "has-fullscreen" : ""}`} aria-label="Terminal sessions">
      {props.sessions.map((session) => (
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
          onTerminate={props.onTerminate}
          subscribeOutput={props.subscribeOutput}
        />
      ))}
    </main>
  );
}
