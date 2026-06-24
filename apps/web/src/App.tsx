import { useState, type ReactNode } from "react";
import { AuthGate, useOwnerToken } from "./components/AuthGate.js";
import { ResumeMemoryPanel } from "./components/ResumeMemoryPanel.js";
import { SavedHostsPanel } from "./components/SavedHostsPanel.js";
import { SessionCreateForm } from "./components/SessionCreateForm.js";
import { SshKeysPanel } from "./components/SshKeysPanel.js";
import { TerminalGrid } from "./components/TerminalGrid.js";
import {
  DEFAULT_MAX_LIVE_SESSIONS,
  isAtLiveSessionLimit,
  liveWorkbenchSessionCount,
  maxLiveSessionsMessage,
  type WorkbenchPanelId,
  workbenchPanelStorageKey
} from "./components/workbenchState.js";
import { RECONNECTING_ERROR, useTerminalSocket } from "./hooks/useTerminalSocket.js";

export function App() {
  const { token, saveToken, clearToken } = useOwnerToken();
  const mux = useTerminalSocket(token);
  const [managementRefreshKey, setManagementRefreshKey] = useState(0);
  const reconnecting = mux.connectionState === "connecting" || mux.lastError === RECONNECTING_ERROR;
  const connectionIssue = mux.connectionState === "disconnected" || mux.connectionState === "error" || reconnecting;
  const showConnectionNotice = connectionIssue && (reconnecting || !mux.connected);
  const showGlobalError = mux.lastError && !reconnecting && !mux.preflightFailure;
  const connectionLabel = mux.connected ? "connected" : reconnecting ? "reconnecting" : mux.connectionState;
  const liveSessionCount = liveWorkbenchSessionCount(mux.sessions);
  const maxLiveSessions = mux.maxLiveSessions ?? DEFAULT_MAX_LIVE_SESSIONS;
  const atLiveSessionLimit = isAtLiveSessionLimit(liveSessionCount, maxLiveSessions);
  const refreshManagement = () => {
    setManagementRefreshKey((value) => value + 1);
    mux.reconnect();
  };
  const startPreflightFailureAnyway = () => {
    if (!mux.preflightFailure) return;
    if (atLiveSessionLimit) return;
    mux.createSession(mux.preflightFailure.input, { skipPreflight: true });
    mux.clearPreflightFailure();
  };

  if (!token) return <AuthGate onToken={saveToken} />;

  return (
    <div className="app-shell">
      <header className="app-header">
        <div>
          <div className="eyebrow">local-only privileged infrastructure</div>
          <h1>codex-mux</h1>
        </div>
        <div className="header-actions">
          <span className="security-pill" aria-label="Security scope">Local only</span>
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

      <section className="workbench-section" aria-labelledby="workbench-heading">
        <div className="workbench-heading">
          <div>
            <h2 id="workbench-heading">Terminal workbench</h2>
            <p>Live terminal sessions stay at the top. Setup and management are below.</p>
          </div>
          <span className={atLiveSessionLimit ? "live-count at-limit" : "live-count"}>
            Live sessions: {liveSessionCount} / {maxLiveSessions}
          </span>
        </div>
        {showConnectionNotice ? (
          <div className="connection-banner" role="status" aria-live="polite">
            {reconnecting
              ? "Waiting for the local backend; sessions remain listed and the socket will retry automatically."
              : "The terminal socket is disconnected. Confirm the backend is running, then reconnect."}
            </div>
        ) : null}
        {showGlobalError ? <div className="error-banner" role="alert">{mux.lastError}</div> : null}
        {atLiveSessionLimit ? (
          <div className="connection-banner" role="status">
            {maxLiveSessionsMessage(maxLiveSessions)}
          </div>
        ) : null}

        <TerminalGrid
          sessions={mux.sessions}
          connected={mux.connected}
          connectionState={mux.connectionState}
          onInput={mux.writeInput}
          onResize={mux.resize}
          onAttach={mux.attachSession}
          onDetach={mux.detachSession}
          onSaveAndClose={mux.saveAndCloseSession}
          onDelete={mux.deleteSession}
          onForgetResume={mux.forgetResumeMemory}
          onTerminate={mux.terminate}
          onClearFailedSessions={mux.clearFailedSessions}
          subscribeOutput={mux.subscribeOutput}
        />
      </section>

      <section className="setup-area" aria-label="Setup and management">
        <CollapsiblePanel panelId="start-session" title="Start session" defaultOpen={liveSessionCount === 0}>
          <SessionCreateForm
            hosts={mux.hosts}
            resumeMemory={mux.resumeMemory}
            disabled={!mux.connected}
            liveSessionCount={liveSessionCount}
            maxLiveSessions={maxLiveSessions}
            preflightFailure={mux.preflightFailure}
            onCreate={mux.createSession}
            onDismissPreflight={mux.clearPreflightFailure}
            onStartAnyway={startPreflightFailureAnyway}
          />
        </CollapsiblePanel>

        <div className="management-grid" aria-label="SSH key, saved host, and resume management">
          <CollapsiblePanel panelId="hosts" title="Hosts" defaultOpen={false}>
            <SavedHostsPanel token={token} hosts={mux.hosts} refreshKey={managementRefreshKey} onChanged={refreshManagement} />
          </CollapsiblePanel>
          <CollapsiblePanel panelId="ssh-keys" title="SSH keys" defaultOpen={false}>
            <SshKeysPanel token={token} refreshKey={managementRefreshKey} onChanged={refreshManagement} />
          </CollapsiblePanel>
          <CollapsiblePanel panelId="resume-memory" title="Resume memory" defaultOpen={false}>
            <ResumeMemoryPanel
              token={token}
              hosts={mux.hosts}
              resumeMemory={mux.resumeMemory}
              onForgetResume={mux.forgetResumeMemory}
              onClearNotCaptured={mux.clearNotCapturedResumeMemory}
              onImported={refreshManagement}
            />
          </CollapsiblePanel>
        </div>
      </section>
    </div>
  );
}

function CollapsiblePanel({
  panelId,
  title,
  defaultOpen,
  children
}: {
  panelId: WorkbenchPanelId;
  title: string;
  defaultOpen: boolean;
  children: ReactNode;
}) {
  const storageKey = workbenchPanelStorageKey(panelId);
  const [open, setOpen] = useState(() => {
    const stored = window.localStorage.getItem(storageKey);
    if (stored === null) return defaultOpen;
    return stored === "true";
  });
  const contentId = `workbench-panel-${panelId}`;

  const toggle = () => {
    setOpen((current) => {
      const next = !current;
      window.localStorage.setItem(storageKey, String(next));
      return next;
    });
  };

  return (
    <section className="collapsible-panel">
      <button
        type="button"
        className="collapsible-trigger"
        onClick={toggle}
        aria-expanded={open}
        aria-controls={contentId}
      >
        <span>{title}</span>
        <span aria-hidden="true">{open ? "Collapse" : "Expand"}</span>
      </button>
      {open ? <div id={contentId} className="collapsible-content">{children}</div> : null}
    </section>
  );
}
