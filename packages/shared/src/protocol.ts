export const PROTOCOL_VERSION = 3 as const;

export type AdapterKind = "mock" | "ssh-tmux-codex" | "local-pty" | "codex-app-server";

export type SessionStatus =
  | "creating"
  | "connecting"
  | "connected"
  | "detached"
  | "recoverable"
  | "exited"
  | "error";

export interface HostSummary {
  id: string;
  label: string;
  defaultCwd: string;
  allowedCwds: string[];
  adapter: AdapterKind;
  enabled: boolean;
}

export interface SessionSummary {
  id: string;
  name: string;
  hostId: string;
  hostLabel: string;
  cwd: string;
  tmuxName: string;
  adapter: AdapterKind;
  status: SessionStatus;
  createdAt: string;
  updatedAt: string;
  exitCode?: number | null;
  exitSignal?: string | null;
  errorMessage?: string;
}

export interface TerminalSize {
  cols: number;
  rows: number;
}

export type AppServerEventKind =
  | "lifecycle"
  | "thread"
  | "turn"
  | "item"
  | "output"
  | "approval"
  | "warning"
  | "error"
  | "raw";

export interface AppServerEvent {
  id: string;
  sessionId: string;
  timestamp: string;
  kind: AppServerEventKind;
  method: string;
  summary: string;
  requestId?: string;
  audited?: boolean;
  details?: unknown;
}

export type ClientToServerMessage =
  | {
      type: "createSession";
      requestId: string;
      hostId: string;
      cwd: string;
      name?: string;
      size: TerminalSize;
    }
  | {
      type: "attachSession";
      requestId: string;
      sessionId: string;
      size: TerminalSize;
    }
  | {
      type: "input";
      sessionId: string;
      data: string;
    }
  | {
      type: "resize";
      sessionId: string;
      size: TerminalSize;
    }
  | {
      type: "detachSession";
      sessionId: string;
    }
  | {
      type: "terminateSession";
      requestId: string;
      sessionId: string;
    }
  | {
      type: "ping";
      requestId: string;
    };

export type ServerToClientMessage =
  | {
      type: "hello";
      protocolVersion: typeof PROTOCOL_VERSION;
      serverTime: string;
      hosts: HostSummary[];
      sessions: SessionSummary[];
    }
  | {
      type: "sessionCreated";
      requestId: string;
      session: SessionSummary;
    }
  | {
      type: "sessionUpdated";
      session: SessionSummary;
    }
  | {
      type: "output";
      sessionId: string;
      data: string;
    }
  | {
      type: "appServerEvent";
      event: AppServerEvent;
    }
  | {
      type: "sessionClosed";
      sessionId: string;
      exitCode?: number | null;
      exitSignal?: string | null;
    }
  | {
      type: "error";
      requestId?: string;
      code: string;
      message: string;
    }
  | {
      type: "pong";
      requestId: string;
      serverTime: string;
    };

export function isTerminalSize(value: unknown): value is TerminalSize {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<TerminalSize>;
  return (
    Number.isInteger(candidate.cols) &&
    Number.isInteger(candidate.rows) &&
    Number(candidate.cols) >= 20 &&
    Number(candidate.cols) <= 500 &&
    Number(candidate.rows) >= 5 &&
    Number(candidate.rows) <= 200
  );
}
