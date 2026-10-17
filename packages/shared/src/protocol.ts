export const PROTOCOL_VERSION = 5 as const;

export type AdapterKind = "mock" | "ssh-tmux-codex" | "local-tmux-codex" | "ssh-tmux-claude" | "local-tmux-claude" | "local-pty" | "codex-app-server";

export type HostDiagnosticCheckName = "host-config" | "key" | "ssh-connect" | "tmux" | "codex" | "cwd" | "pty";

export type HostDiagnosticStatus = "pass" | "fail" | "skipped";

export type HostDiagnosticCategory =
  | "network-timeout"
  | "connection-refused"
  | "host-key-verification"
  | "auth-failed"
  | "key-permission"
  | "ssh-binary-missing"
  | "remote-tmux-missing"
  | "remote-codex-missing"
  | "remote-cwd-missing"
  | "local-cwd-missing"
  | "local-cwd-not-directory"
  | "local-cwd-not-allowlisted"
  | "local-tmux-missing"
  | "local-codex-missing"
  | "local-claude-missing"
  | "remote-claude-missing"
  | "local-pty-unavailable"
  | "local-resume-id-invalid"
  | "local-codex-resume-failed"
  | "unknown";

export interface HostDiagnosticCheck {
  name: HostDiagnosticCheckName;
  ok: boolean;
  status: HostDiagnosticStatus;
  category: HostDiagnosticCategory;
  message: string;
  remediation: string;
}

export interface HostDiagnosticResult {
  hostId: string;
  adapter: AdapterKind;
  cwd: string;
  ok: boolean;
  checks: HostDiagnosticCheck[];
}

export type SessionStatus =
  | "connecting"
  | "connected"
  | "saving-resume"
  | "detached"
  | "stale"
  | "exited"
  | "error"
  | "deleted";

export type ResumeMemoryStatus = "available" | "not-captured" | "forgotten";

export type SessionResumeStatus = "none" | "available" | "saving" | "not-captured";

export type ResumeStrategy = "session-id" | "last-in-cwd" | "unavailable";

export type ResumeMemorySource = "captured" | "external-import" | "manual-ui" | "manual-cli";

export interface CodexResumeMemory {
  id: string;
  hostId: string;
  cwd: string;
  sessionName: string;
  strategy: ResumeStrategy;
  resumeArg?: string;
  resumeArgPreview?: string;
  displayResumeCommand?: string;
  capturedAt?: string;
  savedAt?: string;
  sourceSessionId?: string;
  tmuxName?: string;
  codexCommand?: string;
  source?: ResumeMemorySource;
  note?: string;
  importedAt?: string;
  status: ResumeMemoryStatus;
  reason?: string;
  createdAt: string;
  updatedAt: string;
}

export interface HostSummary {
  id: string;
  label: string;
  defaultCwd: string;
  allowedCwds: string[];
  adapter: AdapterKind;
  enabled: boolean;
  codexCommand?: string;
  tmuxPrefix?: string;
  sshMode: "mock" | "alias" | "structured" | "local";
  sshAlias?: string;
  ssh?: {
    host: string;
    port: number;
    user: string;
    identityKeyId: string;
  };
  connectionSummary?: string;
}

export interface LocalProjectSummary {
  name: string;
  absolutePath: string;
  root: string;
  allowlisted: boolean;
}

export interface SshKeySummary {
  id: string;
  label: string;
  enabled: boolean;
  createdAt: string;
  fingerprint?: string | null;
  comment?: string;
  managed: boolean;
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
  isNamed?: boolean;
  startedWithResume?: boolean;
  resumeStatus?: SessionResumeStatus;
  resumeMemoryId?: string;
  resumeStrategy?: ResumeStrategy;
  resumeArgPreview?: string;
  displayResumeCommand?: string;
  telemetry?: SessionTelemetrySummary;
}

export interface SessionTelemetrySummary {
  state: "unavailable" | "connecting" | "connected" | "disconnected";
  threadId?: string;
  transport?: "local" | "ssh";
  lastEventAt?: string;
  failureReason?: string;
  completedTurns?: number;
  completedTurnKeys?: string[];
  endpoint?: string;
  proxyEndpoint?: string;
  codexVersion?: string;
  appServerPid?: number;
  collectorInitialized?: boolean;
  traceEnabled?: boolean;
  tunnelState?: "connected" | "disconnected";
  lastTokenEventAt?: string;
  lastCompletedTurnEventAt?: string;
  activeContextTokens?: number;
  modelContextWindow?: number;
  cumulativeTokens?: number;
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  reasoningOutputTokens?: number;
}

export interface TerminalSize {
  cols: number;
  rows: number;
}

export type PromptWarningSeverity = "info" | "advisory" | "warning" | "critical";

export interface PromptThresholdConfiguration {
  advisoryTokenThreshold: number;
  strongWarningTokenThreshold: number;
  confirmationRequiredTokenThreshold: number;
  contextRiskWarningPercent: number;
  contextRiskCriticalPercent: number;
  requireConfirmation: boolean;
  defaultSpecificationDirectory: string;
  preferredSpecificationExtension: string;
}

export interface CodexContextStatus {
  state: "unavailable" | "estimated" | "available";
  message: string;
  contextWindowTokens?: number;
  usedTokens?: number;
  remainingTokens?: number;
  percentRemaining?: number;
  source?: string;
}

export interface SessionContextUsageSummary {
  state: "available" | "unavailable";
  threadId?: string;
  usedTokens?: number;
  modelContextWindow?: number;
  usedPercent?: number;
  cumulativeTokens?: number;
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  reasoningOutputTokens?: number;
  updatedAt?: string;
  source?: string;
  message?: string;
}

export interface SessionTurnUsageSummary {
  state: "available" | "unavailable";
  completedTurns: number;
  threadId?: string;
  updatedAt?: string;
  source?: string;
  message?: string;
}

export interface SessionUsageSummary {
  sessionId: string;
  threadId?: string;
  context: SessionContextUsageSummary;
  turns: SessionTurnUsageSummary;
}

export interface AccountUsageSummary {
  state: "available" | "unavailable" | "loading";
  label: string;
  totalTokens?: number;
  periodLabel?: string;
  updatedAt?: string;
  source?: string;
  message?: string;
}

export interface UsageMetricsConfiguration {
  enabled: boolean;
  accountUsageRefreshMinutes: number;
  telemetryMethods: {
    threadTokenUsageUpdated: boolean;
    turnCompleted: boolean;
    accountUsageRead: boolean;
  };
}

export interface UsageMetricsSnapshot {
  sessions: Record<string, SessionUsageSummary>;
  account: AccountUsageSummary;
  configuration: UsageMetricsConfiguration;
}

export interface TerminalLayoutConfiguration {
  terminalHeight: string;
  terminalMaxHeight: string;
  collapseInactiveSessions: boolean;
}

export interface SavedSpecificationSummary {
  absolutePath: string;
  relativePath: string;
  bytesWritten: number;
  createdAt: string;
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
      skipPreflight?: boolean;
      resumeMode?: "auto" | "fresh";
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
      type: "sendPrompt";
      requestId: string;
      sessionId: string;
      data: string;
      pressEnter: boolean;
      bracketedPaste: boolean;
    }
  | {
      type: "savePromptSpecificationAndSendReference";
      requestId: string;
      sessionId: string;
      data: string;
      destinationDirectory: string;
      filename: string;
      referenceInstruction: string;
      pressEnter: boolean;
      bracketedPaste: boolean;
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
      type: "requestSaveAndCloseSession";
      requestId: string;
      sessionId: string;
    }
  | {
      type: "deleteSession";
      requestId: string;
      sessionId: string;
      mode: "delete-card" | "save-close-delete";
    }
  | {
      type: "terminateSession";
      requestId: string;
      sessionId: string;
    }
  | {
      type: "clearFailedSessions";
      requestId: string;
    }
  | {
      type: "clearEndedSessions";
      requestId: string;
    }
  | {
      type: "forgetResumeMemory";
      requestId: string;
      hostId: string;
      cwd: string;
      sessionName: string;
    }
  | {
      type: "listResumeMemory";
      requestId: string;
    }
  | {
      type: "refreshAccountUsage";
      requestId: string;
    }
  | {
      type: "clearNotCapturedResumeMemory";
      requestId: string;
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
      resumeMemory: CodexResumeMemory[];
      maxLiveSessions: number;
      promptThresholds: PromptThresholdConfiguration;
      codexContext: CodexContextStatus;
      terminalLayout: TerminalLayoutConfiguration;
      usageMetrics: UsageMetricsSnapshot;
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
      type: "sessionsCleared";
      requestId: string;
      sessionIds: string[];
    }
  | {
      type: "sessionDeleted";
      requestId: string;
      sessionId: string;
    }
  | {
      type: "saveAndCloseResult";
      requestId: string;
      sessionId: string;
      ok: boolean;
      message: string;
      memory?: CodexResumeMemory;
    }
  | {
      type: "promptSendProgress";
      requestId: string;
      sessionId: string;
      sentBytes: number;
      totalBytes: number;
    }
  | {
      type: "promptSendResult";
      requestId: string;
      sessionId: string;
      ok: boolean;
      message: string;
      savedSpecification?: SavedSpecificationSummary;
    }
  | {
      type: "resumeMemoryUpdated";
      memory: CodexResumeMemory;
    }
  | {
      type: "resumeMemoryList";
      requestId: string;
      memory: CodexResumeMemory[];
    }
  | {
      type: "usageMetricsUpdated";
      requestId?: string;
      usageMetrics: UsageMetricsSnapshot;
    }
  | {
      type: "error";
      requestId?: string;
      code: string;
      message: string;
      preflight?: HostDiagnosticResult;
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
