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
import { RECONNECTING_ERROR, SOCKET_AUTH_FAILED_MESSAGE, SOCKET_BACKEND_UNAVAILABLE_MESSAGE, useTerminalSocket } from "./hooks/useTerminalSocket.js";
import { accountUsageDisplay } from "./usage/usageFormatting.js";

export function App() {
  const { token, saveToken, clearToken } = useOwnerToken();
  const mux = useTerminalSocket(token);
  const reconnecting = mux.connectionState === "connecting" || mux.connectionState === "reconnecting" || mux.lastError === RECONNECTING_ERROR;
  const connectionIssue = mux.connectionState !== "idle" && mux.connectionState !== "connected";
  const showConnectionNotice = connectionIssue && (reconnecting || !mux.connected);
  const showGlobalError = mux.lastError && !reconnecting && !mux.preflightFailure && mux.connectionState !== "auth-failed" && mux.connectionState !== "backend-unavailable";
  const connectionLabel = mux.connected ? "connected" : formatConnectionState(mux.connectionState);
  const liveSessionCount = liveWorkbenchSessionCount(mux.sessions);
  const maxLiveSessions = mux.maxLiveSessions ?? DEFAULT_MAX_LIVE_SESSIONS;
  const atLiveSessionLimit = isAtLiveSessionLimit(liveSessionCount, maxLiveSessions);
  const accountUsage = accountUsageDisplay(mux.usageMetrics.account, !mux.connected);
  const refreshManagement = () => {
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
        <div className="app-identity">
          <img className="promptopus-logo" src="/promptopus-icon-192.png" alt="" aria-hidden="true" />
          <h1>Promptopus</h1>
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
          <button type="button" className="lock-action" onClick={clearToken}>Lock</button>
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
        <div className="account-usage-strip" role="status" aria-live="polite">
          <span className="account-usage-label">Account usage</span>
          <strong title={accountUsage.title}>{accountUsage.label}</strong>
          <button type="button" onClick={mux.refreshAccountUsage} disabled={!mux.connected}>
            Refresh
          </button>
        </div>
        {showConnectionNotice ? (
          <div className="connection-banner" role="status" aria-live="polite">
            {socketNoticeText(mux.connectionState, mux.hosts.length)}
            </div>
        ) : null}
        {mux.setupError ? <div className="error-banner" role="alert">{mux.setupError}</div> : null}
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
          onSendPrompt={mux.sendPrompt}
          promptThresholds={mux.promptThresholds}
          terminalLayout={mux.terminalLayout}
          codexContext={mux.codexContext}
          usageBySessionId={mux.usageMetrics.sessions}
          usageStale={!mux.connected}
          promptSendStatuses={mux.promptSendStatuses}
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
            socketMessage={mux.connected ? null : socketNoticeText(mux.connectionState, mux.hosts.length)}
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
            <SavedHostsPanel
              token={token}
              hosts={mux.hosts}
              sshKeys={mux.sshKeys}
              localProjects={mux.localProjects}
              setupLoading={mux.setupLoading}
              setupError={mux.setupError}
              onChanged={refreshManagement}
            />
          </CollapsiblePanel>
          <CollapsiblePanel panelId="ssh-keys" title="SSH keys" defaultOpen={false}>
            <SshKeysPanel token={token} keys={mux.sshKeys} setupLoading={mux.setupLoading} setupError={mux.setupError} onChanged={refreshManagement} />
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

function formatConnectionState(state: string): string {
  if (state === "auth-failed") return "auth failed";
  if (state === "backend-unavailable") return "backend unavailable";
  return state;
}

function socketNoticeText(state: string, hostCount: number): string {
  if (state === "auth-failed") return SOCKET_AUTH_FAILED_MESSAGE;
  if (state === "backend-unavailable") return SOCKET_BACKEND_UNAVAILABLE_MESSAGE;
  if (state === "connecting" || state === "reconnecting") {
    return hostCount > 0
      ? "Terminal socket reconnecting. Saved hosts are still available; starting sessions requires the socket."
      : "Terminal socket reconnecting. Setup data will load through REST when the backend is available.";
  }
  return "The terminal socket is disconnected. Saved setup data stays available; reconnect before starting live sessions.";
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
