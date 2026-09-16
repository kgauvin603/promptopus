import type { SessionStatus, SessionSummary } from "@promptopus/shared/protocol";

export const DEFAULT_MAX_LIVE_SESSIONS = 6;
export const DEFAULT_COLLAPSE_INACTIVE_SESSIONS = true;

// Live workbench sessions occupy one of the visible terminal slots. Stale rows
// remain recoverable after restart, but they do not count as actively live until
// the owner attaches.
export const LIVE_WORKBENCH_STATUSES = new Set<SessionStatus>([
  "connecting",
  "connected",
  "saving-resume",
  "detached"
]);

export const WORKBENCH_PANEL_IDS = ["start-session", "hosts", "ssh-keys", "resume-memory"] as const;
export type WorkbenchPanelId = typeof WORKBENCH_PANEL_IDS[number];

export function isLiveWorkbenchSession(session: Pick<SessionSummary, "status">): boolean {
  return LIVE_WORKBENCH_STATUSES.has(session.status);
}

export function liveWorkbenchSessionCount(sessions: Array<Pick<SessionSummary, "status">>): number {
  return sessions.filter(isLiveWorkbenchSession).length;
}

export function isAtLiveSessionLimit(liveCount: number, maxLiveSessions: number): boolean {
  return liveCount >= Math.max(1, maxLiveSessions);
}

export function maxLiveSessionsMessage(maxLiveSessions: number): string {
  return `Maximum ${maxLiveSessions} live terminal sessions reached. Save & close, delete, or kill a session before starting another.`;
}

export function workbenchPanelStorageKey(panelId: WorkbenchPanelId): string {
  return `codex-mux.ui.panel.${panelId}.open`;
}

export function workbenchSessionCollapseStorageKey(sessionId: string): string {
  return `codex-mux.ui.session.${sessionId}.collapsed`;
}

export function isWorkbenchPanelStorageKey(key: string): boolean {
  return WORKBENCH_PANEL_IDS.some((panelId) => workbenchPanelStorageKey(panelId) === key);
}

export function isWorkbenchSessionCollapseStorageKey(key: string): boolean {
  return /^codex-mux\.ui\.session\.[A-Za-z0-9_.:-]+\.collapsed$/.test(key);
}
