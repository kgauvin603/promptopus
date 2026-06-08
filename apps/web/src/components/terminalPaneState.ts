import type { SessionStatus } from "@codex-mux/shared/protocol";

export const PAUSED_OUTPUT_CHUNK_LIMIT = 500;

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
  return connected && status !== "exited";
}

export function canAutoAttachSession(status: SessionStatus, connected: boolean): boolean {
  return canAttachSession(status, connected) && status !== "recoverable";
}

export function canTerminateSession(status: SessionStatus): boolean {
  return status !== "exited" && status !== "recoverable";
}
