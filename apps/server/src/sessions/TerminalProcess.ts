import type { AppServerEvent } from "@promptopus/shared/protocol";

export interface TerminalExit {
  exitCode: number | null;
  signal: string | null;
}

export type StructuredProcessEvent = Omit<AppServerEvent, "id" | "sessionId" | "timestamp"> & {
  timestamp?: string;
};

export interface TerminalProcess {
  write(data: string): void;
  /**
   * Ask Codex to exit through an adapter-specific control plane. Implementations
   * must not expose raw SSH commands or shell snippets to browser callers.
   */
  sendSaveCloseCommand?(command: "/quit" | "/exit"): Promise<boolean>;
  /**
   * Return whether the managed remote session still exists when the adapter can
   * check that without writing into the interactive terminal stream.
   */
  isSessionRunning?(): Promise<boolean>;
  /**
   * Change terminal dimensions only. Implementations must not write resize
   * commands to stdin and must not emit terminal output for resize requests.
   */
  resize(cols: number, rows: number): void;
  dispose(): void;
  kill(): void;
  onData(callback: (data: string) => void): void;
  onExit(callback: (exit: TerminalExit) => void): void;
  onStructuredEvent?(callback: (event: StructuredProcessEvent) => void): void;
}
