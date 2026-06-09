import { AuthGate, useOwnerToken } from "./components/AuthGate.js";
import { SessionCreateForm } from "./components/SessionCreateForm.js";
import { TerminalGrid } from "./components/TerminalGrid.js";
import { RECONNECTING_ERROR, useTerminalSocket } from "./hooks/useTerminalSocket.js";

export function App() {
  const { token, saveToken, clearToken } = useOwnerToken();
  const mux = useTerminalSocket(token);
  const reconnecting = mux.connectionState === "connecting" || mux.lastError === RECONNECTING_ERROR;
  const connectionIssue = mux.connectionState === "disconnected" || mux.connectionState === "error" || reconnecting;
  const showConnectionNotice = connectionIssue && (reconnecting || !mux.connected);
  const showGlobalError = mux.lastError && !reconnecting;
  const connectionLabel = mux.connected ? "connected" : reconnecting ? "reconnecting" : mux.connectionState;

  if (!token) return <AuthGate onToken={saveToken} />;

  return (
    <div className="app-shell">
      <header className="app-header">
        <div>
          <div className="eyebrow">local-only privileged infrastructure</div>
          <h1>codex-mux</h1>
        </div>
        <div className="header-actions">
          <span
            className={mux.connected ? "connection ok" : reconnecting ? "connection pending" : "connection bad"}
            aria-live="polite"
            aria-label={`WebSocket status: ${connectionLabel}`}
          >
            Socket: {connectionLabel}
          </span>
          <button type="button" onClick={mux.reconnect}>Reconnect socket</button>
          <button type="button" onClick={clearToken}>Lock</button>
        </div>
      </header>

      <section className="control-panel">
        <SessionCreateForm hosts={mux.hosts} disabled={!mux.connected} onCreate={mux.createSession} />
        {showConnectionNotice ? (
          <div className="connection-banner" role="status" aria-live="polite">
            {reconnecting
              ? "Waiting for the local backend; sessions remain listed and the socket will retry automatically."
              : "The terminal socket is disconnected. Confirm the backend is running, then reconnect."}
          </div>
        ) : null}
        {showGlobalError ? <div className="error-banner" role="alert">{mux.lastError}</div> : null}
      </section>

      <TerminalGrid
        sessions={mux.sessions}
        connected={mux.connected}
        connectionState={mux.connectionState}
        onInput={mux.writeInput}
        onResize={mux.resize}
        onAttach={mux.attachSession}
        onDetach={mux.detachSession}
        onTerminate={mux.terminate}
        subscribeOutput={mux.subscribeOutput}
      />
    </div>
  );
}
