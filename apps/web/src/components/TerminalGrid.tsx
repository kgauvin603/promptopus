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
      if (event.key === "Escape") setFullscreenId(null);
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [fullscreenId]);

  if (props.sessions.length === 0) {
    const emptyTitle = props.connectionState === "connecting"
      ? "Connecting to terminal socket"
      : props.connectionState === "error" || props.connectionState === "disconnected"
        ? "No active socket connection"
        : "No sessions yet";
    const emptyCopy = props.connectionState === "connecting"
      ? "Session controls will appear after the local WebSocket opens."
      : props.connectionState === "error" || props.connectionState === "disconnected"
        ? "Use Reconnect after confirming the local server is running."
        : "Start with the mock host, then enable real SSH hosts in config/hosts.local.json.";

    return (
      <section className="empty-state" role="status" aria-live="polite">
        <h2>{emptyTitle}</h2>
        <p>{emptyCopy}</p>
      </section>
    );
  }

  return (
    <main className="terminal-grid">
      {props.sessions.map((session) => (
        <TerminalPane
          key={session.id}
          session={session}
          connected={props.connected}
          focused={focusedId === session.id}
          fullscreen={fullscreenId === session.id}
          onFocus={() => setFocusedId(session.id)}
          onToggleFullscreen={() => setFullscreenId((current) => current === session.id ? null : session.id)}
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
