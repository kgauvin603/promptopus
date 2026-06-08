import { AuthGate, useOwnerToken } from "./components/AuthGate.js";
import { SessionCreateForm } from "./components/SessionCreateForm.js";
import { TerminalGrid } from "./components/TerminalGrid.js";
import { useTerminalSocket } from "./hooks/useTerminalSocket.js";

export function App() {
  const { token, saveToken, clearToken } = useOwnerToken();
  const mux = useTerminalSocket(token);

  if (!token) return <AuthGate onToken={saveToken} />;

  return (
    <div className="app-shell">
      <header className="app-header">
        <div>
          <div className="eyebrow">local-only privileged infrastructure</div>
          <h1>codex-mux</h1>
        </div>
        <div className="header-actions">
          <span className={mux.connected ? "connection ok" : "connection bad"} aria-live="polite">{mux.connectionState}</span>
          <button type="button" onClick={mux.reconnect}>Reconnect</button>
          <button type="button" onClick={clearToken}>Lock</button>
        </div>
      </header>

      <section className="control-panel">
        <SessionCreateForm hosts={mux.hosts} disabled={!mux.connected} onCreate={mux.createSession} />
        {mux.lastError ? <div className="error-banner" role="alert">{mux.lastError}</div> : null}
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
