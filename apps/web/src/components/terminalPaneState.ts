import { isTerminalSize, type SessionStatus, type SessionSummary, type TerminalSize } from "@promptopus/shared/protocol";

export const PAUSED_OUTPUT_CHUNK_LIMIT = 500;
export const DEFAULT_TERMINAL_SIZE: TerminalSize = { cols: 120, rows: 32 };

export function validTerminalSizeOrNull(size: TerminalSize | null | undefined): TerminalSize | null {
  return isTerminalSize(size) ? size : null;
}

export function terminalSizeOrDefault(size: TerminalSize | null | undefined): TerminalSize {
  return validTerminalSizeOrNull(size) ?? DEFAULT_TERMINAL_SIZE;
}

export function terminalSizesEqual(left: TerminalSize | null | undefined, right: TerminalSize | null | undefined): boolean {
  return Boolean(left && right && left.cols === right.cols && left.rows === right.rows);
}

export interface PausedOutputBuffer {
  chunks: string[];
  droppedChunks: number;
}

export function emptyPausedOutputBuffer(): PausedOutputBuffer {
  return { chunks: [], droppedChunks: 0 };
}

export function appendPausedOutput(
  buffer: PausedOutputBuffer,
  data: string,
  limit = PAUSED_OUTPUT_CHUNK_LIMIT
): PausedOutputBuffer {
  const safeLimit = Math.max(1, Math.floor(limit));
  const chunks = [...buffer.chunks, data];
  const overflow = Math.max(0, chunks.length - safeLimit);

  return {
    chunks: overflow === 0 ? chunks : chunks.slice(overflow),
    droppedChunks: buffer.droppedChunks + overflow
  };
}

export function selectFocusedSessionId(currentFocusedId: string | null, sessionIds: string[]): string | null {
  if (currentFocusedId && sessionIds.includes(currentFocusedId)) return currentFocusedId;
  return sessionIds[0] ?? null;
}

export function canAttachSession(status: SessionStatus, connected: boolean): boolean {
  return connected && status !== "exited" && status !== "error" && status !== "deleted" && status !== "saving-resume";
}

export function canAutoAttachSession(status: SessionStatus, connected: boolean): boolean {
  return canAttachSession(status, connected) && status !== "stale";
}

export function canTerminateSession(status: SessionStatus): boolean {
  return status !== "exited" && status !== "stale" && status !== "deleted" && status !== "saving-resume";
}

export function isCodexSession(session: Pick<SessionSummary, "adapter">): boolean {
  return session.adapter === "ssh-tmux-codex" || session.adapter === "local-tmux-codex";
}

export function shouldShowSaveAndClose(session: Pick<SessionSummary, "adapter" | "status">): boolean {
  return isCodexSession(session) && session.status !== "exited" && session.status !== "deleted" && session.status !== "error";
}

export function canRequestSaveAndClose(session: Pick<SessionSummary, "adapter" | "status">, connected: boolean): boolean {
  return connected && shouldShowSaveAndClose(session) && session.status !== "saving-resume" && session.status !== "stale";
}

export function canSendPrompt(session: Pick<SessionSummary, "status">, connected: boolean, attached: boolean): boolean {
  return connected && attached && (session.status === "connecting" || session.status === "connected");
}

export function formatSessionTimestamp(value: string): string {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "unknown";

  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit"
  }).format(date);
}

export function sessionInfoText(session: SessionSummary): string {
  const lines = [
    `Name: ${session.name}`,
    `Session ID: ${session.id}`,
    `Host: ${session.hostLabel} (${session.hostId})`,
    `Adapter: ${session.adapter}`,
    `CWD: ${session.cwd}`,
    `tmux: ${session.tmuxName}`,
    `Status: ${session.status}`,
    `Created: ${session.createdAt}`,
    `Updated: ${session.updatedAt}`
  ];

  if (session.exitCode !== undefined && session.exitCode !== null) lines.push(`Exit code: ${session.exitCode}`);
  if (session.exitSignal !== undefined && session.exitSignal !== null) lines.push(`Exit signal: ${session.exitSignal}`);
  if (session.errorMessage) lines.push(`Last error: ${session.errorMessage}`);

  return lines.join("\n");
}
