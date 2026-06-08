import type { AppServerEvent } from "@codex-mux/shared/protocol";

export interface TerminalExit {
  exitCode: number | null;
  signal: string | null;
}

export type StructuredProcessEvent = Omit<AppServerEvent, "id" | "sessionId" | "timestamp"> & {
  timestamp?: string;
};

export interface TerminalProcess {
  write(data: string): void;
  resize(cols: number, rows: number): void;
  dispose(): void;
  kill(): void;
  onData(callback: (data: string) => void): void;
  onExit(callback: (exit: TerminalExit) => void): void;
  onStructuredEvent?(callback: (event: StructuredProcessEvent) => void): void;
}
