import { nanoid } from "nanoid";
import type { CodexContextStatus, CodexResumeMemory, HostDiagnosticResult, PromptThresholdConfiguration, ResumeStrategy, SavedSpecificationSummary, ServerToClientMessage, SessionSummary, TerminalLayoutConfiguration, TerminalSize, UsageMetricsSnapshot } from "@promptopus/shared/protocol";
import { isTerminalSize, PROTOCOL_VERSION } from "@promptopus/shared/protocol";
import type { AuditLog } from "../db/auditLog.js";
import type { SessionStore } from "../db/sessionStore.js";
import type { HostRegistry } from "../config/hostRegistry.js";
import type { HostConfig } from "../config/hostRegistry.js";
import { resolveTmuxExecutable } from "../config/localCommands.js";
import { runHostDiagnostics } from "../diagnostics/hostDiagnostics.js";
import { sanitizeId, sanitizeTmuxName } from "../utils/safeNames.js";
import type { CodexTuiLaunchConfig } from "./codexTuiConfig.js";
import type { TerminalProcess } from "./TerminalProcess.js";
import { SpecificationFileService } from "./SpecificationFileService.js";
import { CodexUsageTelemetry, type AccountUsageProvider } from "../telemetry/codexUsageTelemetry.js";
import { stopLocalAppServerTelemetry } from "../telemetry/LocalAppServerTelemetry.js";
import { MockTerminalProcess } from "./adapters/MockTerminalAdapter.js";
import { LocalTmuxCodexProcess } from "./adapters/LocalTmuxCodexAdapter.js";
import { SshTmuxCodexProcess, type CodexResumeLaunch, type SshTmuxStartMode } from "./adapters/SshTmuxCodexAdapter.js";
import {
  appendRollingOutputBuffer,
  codexResumeLastMemoryMetadata,
  normalizeResumeSessionName,
  parseCodexResumeOutput,
  parseExternalCodexSessionId,
  redactedResumeMetadata,
  resumeMemoryId
} from "./codexResume.js";

export type ClientSender = (message: ServerToClientMessage) => void;
const DEFAULT_SAVE_CLOSE_TIMEOUT_MS = 30_000;
const SAVE_CLOSE_POLL_INTERVAL_MS = 500;
const DEFAULT_PROMPT_PASTE_MAX_BYTES = 200 * 1024;
const DEFAULT_PROMPT_PASTE_CHUNK_BYTES = 4_096;
const DEFAULT_PROMPT_PASTE_CHUNK_DELAY_MS = 10;
const DEFAULT_TERMINAL_LAYOUT: TerminalLayoutConfiguration = {
  terminalHeight: "60vh",
  terminalMaxHeight: "760px",
  collapseInactiveSessions: true
};

interface ManagedSession {
  summary: SessionSummary;
  process: TerminalProcess | null;
  clients: Set<ClientSender>;
  outputBuffer: string;
  explicitSessionName: string | null;
  saveCloseSequence: Promise<void> | undefined;
  saveCloseRequestIds: Set<string>;
  promptSendSequence: Promise<void> | undefined;
  deleteAfterSaveRequestId: string | undefined;
  resumeMemory: CodexResumeMemory | undefined;
  lastSize: TerminalSize | undefined;
}

interface CreateSessionInput {
  hostId: string;
  cwd: string;
  name?: string;
  size: TerminalSize;
  actor: string;
  preflightSkipped?: boolean;
  resumeMode?: "auto" | "fresh";
}

interface PreflightSessionInput {
  hostId: string;
  cwd: string;
  actor: string;
}

export interface ImportExternalResumeInput {
  hostId: string;
  cwd: string;
  sessionName: string;
  sessionId?: string;
  pastedResumeCommand?: string;
  note?: string;
  overwrite?: boolean;
  actor: string;
  source?: "external-import" | "manual-ui" | "manual-cli";
}

export interface SessionManagerOptions {
  hostRegistry: HostRegistry;
  auditLog: AuditLog;
  sessionStore?: SessionStore;
  sshBatchMode: boolean;
  maxSessions: number;
  maxLiveSessions?: number;
  maxSessionsPerHost: number;
  idleTimeoutMs: number;
  saveCloseTimeoutMs?: number;
  promptPaste?: {
    maxBytes?: number;
    chunkBytes?: number;
    chunkDelayMs?: number;
  };
  promptThresholds?: PromptThresholdConfiguration;
  terminalLayout?: TerminalLayoutConfiguration;
  localPathExtra?: string;
  codexTui?: CodexTuiLaunchConfig;
  usageMetrics?: {
    enabled: boolean;
    accountUsageRefreshMinutes: number;
    accountUsageProvider?: AccountUsageProvider;
  };
  localAppServerTelemetry?: boolean;
  processFactory?: TerminalProcessFactory;
}

export interface TerminalProcessFactoryInput {
  sessionId: string;
  host: HostConfig;
  cwd: string;
  name: string;
  tmuxName: string;
  size: TerminalSize;
  sshBatchMode: boolean;
  mode: SshTmuxStartMode;
  resumeStrategy?: Extract<ResumeStrategy, "session-id" | "last-in-cwd">;
  resumeArg?: string;
}

export type TerminalProcessFactory = (input: TerminalProcessFactoryInput) => TerminalProcess;

export interface SaveAndCloseActiveResult {
  requested: string[];
  skipped: Array<{ sessionId: string; reason: string }>;
}

export interface SendPromptInput {
  sessionId: string;
  data: string;
  actor: string;
  pressEnter: boolean;
  bracketedPaste: boolean;
  onProgress?: (progress: { sentBytes: number; totalBytes: number }) => void;
}

export interface SavePromptSpecificationAndSendReferenceInput {
  sessionId: string;
  data: string;
  destinationDirectory: string;
  filename: string;
  referenceInstruction: string;
  actor: string;
  pressEnter: boolean;
  bracketedPaste: boolean;
  onProgress?: (progress: { sentBytes: number; totalBytes: number }) => void;
}

export class SavedSpecificationReferenceSendError extends Error {
  constructor(message: string, readonly savedSpecification: SavedSpecificationSummary) {
    super(message);
    this.name = "SavedSpecificationReferenceSendError";
  }
}

interface PromptPasteConfig {
  maxBytes: number;
  chunkBytes: number;
  chunkDelayMs: number;
}

function terminalSizesEqual(left: TerminalSize | undefined, right: TerminalSize): boolean {
  return left !== undefined && left.cols === right.cols && left.rows === right.rows;
}

function cloneTerminalSize(size: TerminalSize): TerminalSize {
  return { cols: size.cols, rows: size.rows };
}

function assertRequiredTerminalSize(size: TerminalSize): void {
  if (!isTerminalSize(size)) throw new Error("valid terminal size is required");
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function defaultPromptThresholds(): PromptThresholdConfiguration {
  return {
    advisoryTokenThreshold: 8_000,
    strongWarningTokenThreshold: 16_000,
    confirmationRequiredTokenThreshold: 32_000,
    contextRiskWarningPercent: 20,
    contextRiskCriticalPercent: 50,
    requireConfirmation: true,
    defaultSpecificationDirectory: ".codex/specifications",
    preferredSpecificationExtension: "md"
  };
}

function unavailableCodexContext(): CodexContextStatus {
  return {
    state: "unavailable",
    message: "Context remaining: unavailable. Codex CLI does not currently expose reliable context usage metadata to codex-mux.",
    source: "codex-cli"
  };
}

function saveCloseResultMessage(memory: CodexResumeMemory | null | undefined): string {
  if (memory?.status !== "available") return "Resume not captured.";
  if (memory.strategy === "last-in-cwd") return "Resume saved using latest Codex session in this CWD.";
  return "Resume saved.";
}

export class SessionManager {
  private readonly sessions = new Map<string, ManagedSession>();
  private readonly idleTimer: NodeJS.Timeout | undefined;
  private readonly saveCloseTimeoutMs: number;
  private readonly maxLiveSessions: number;
  private readonly promptPaste: PromptPasteConfig;
  private readonly promptThresholds: PromptThresholdConfiguration;
  private readonly terminalLayout: TerminalLayoutConfiguration;
  private readonly specificationFiles: SpecificationFileService;
  private readonly usageTelemetry: CodexUsageTelemetry;

  constructor(private readonly options: SessionManagerOptions) {
    this.saveCloseTimeoutMs = options.saveCloseTimeoutMs ?? DEFAULT_SAVE_CLOSE_TIMEOUT_MS;
    this.maxLiveSessions = options.maxLiveSessions ?? 6;
    this.promptPaste = {
      maxBytes: options.promptPaste?.maxBytes ?? DEFAULT_PROMPT_PASTE_MAX_BYTES,
      chunkBytes: options.promptPaste?.chunkBytes ?? DEFAULT_PROMPT_PASTE_CHUNK_BYTES,
      chunkDelayMs: options.promptPaste?.chunkDelayMs ?? DEFAULT_PROMPT_PASTE_CHUNK_DELAY_MS
    };
    this.promptThresholds = options.promptThresholds ?? defaultPromptThresholds();
    this.terminalLayout = options.terminalLayout ?? DEFAULT_TERMINAL_LAYOUT;
    this.specificationFiles = new SpecificationFileService(options.hostRegistry);
    this.usageTelemetry = new CodexUsageTelemetry({
      enabled: options.usageMetrics?.enabled ?? false,
      accountUsageRefreshMinutes: options.usageMetrics?.accountUsageRefreshMinutes ?? 10,
      ...(options.usageMetrics?.accountUsageProvider === undefined ? {} : { accountUsageProvider: options.usageMetrics.accountUsageProvider })
    });
    this.restoreStaleSessions();
    if (options.idleTimeoutMs > 0) {
      this.idleTimer = setInterval(() => this.expireIdleSessions(), Math.min(options.idleTimeoutMs, 60_000));
      this.idleTimer.unref();
    }
  }

  list(): SessionSummary[] {
    return [...this.sessions.values()].map((session) => ({ ...session.summary }));
  }

  listResumeMemory(): CodexResumeMemory[] {
    return (this.options.sessionStore?.listResumeMemory() ?? []).map(safeResumeMemoryForClient);
  }

  usageMetrics(): UsageMetricsSnapshot {
    return this.usageTelemetry.snapshot(this.list());
  }

  async refreshAccountUsage(): Promise<UsageMetricsSnapshot> {
    await this.usageTelemetry.refreshAccountUsage();
    return this.usageMetrics();
  }

  hasActiveSessionsForHost(hostId: string): boolean {
    return this.activeSessionCount(hostId) > 0;
  }

  async preflightCreate(input: PreflightSessionInput): Promise<HostDiagnosticResult | null> {
    const host = this.options.hostRegistry.getEnabled(input.hostId);
    if (host.adapter !== "ssh-tmux-codex" && host.adapter !== "local-tmux-codex") return null;

    const result = await runHostDiagnostics({
      hostRegistry: this.options.hostRegistry,
      hostId: input.hostId,
      cwd: input.cwd,
      sshBatchMode: this.options.sshBatchMode,
      localPathExtra: this.options.localPathExtra ?? ""
    });

    this.options.auditLog.write({
      type: "session.preflight",
      actor: input.actor,
      hostId: result.hostId,
      cwd: result.cwd,
      adapter: result.adapter,
      result: result.ok ? "success" : "failure",
      metadata: {
        checks: result.checks.map((check) => ({
          name: check.name,
          status: check.status,
          category: check.category
        }))
      }
    });

    return result;
  }

  create(input: CreateSessionInput, sender: ClientSender): SessionSummary {
    assertRequiredTerminalSize(input.size);
    if (this.liveSessionCount() >= this.maxLiveSessions) {
      throw new Error(`Maximum ${this.maxLiveSessions} live terminal sessions reached. Save & close, delete, or kill a session before starting another.`);
    }
    if (this.activeSessionCount() >= this.options.maxSessions) {
      throw new Error(`Session limit reached: maximum ${this.options.maxSessions} active sessions`);
    }

    const host = this.options.hostRegistry.getEnabled(input.hostId);
    if (host.adapter === "local-tmux-codex" && !this.options.processFactory && !resolveTmuxExecutable(this.options.localPathExtra ?? "")) {
      throw new Error("Local tmux is not installed or not on PATH. Run brew install tmux, then restart codex-mux.");
    }
    if (this.activeSessionCount(host.id) >= this.options.maxSessionsPerHost) {
      throw new Error(`Session limit reached for host ${host.id}: maximum ${this.options.maxSessionsPerHost} active sessions`);
    }

    const cwd = this.options.hostRegistry.assertAllowedCwd(host, input.cwd);
    const id = nanoid(12);
    const now = new Date().toISOString();
    const explicitSessionName = normalizeResumeSessionName(input.name ?? "");
    const displayName = explicitSessionName ?? `${host.label} ${new Date().toLocaleTimeString()}`;
    const tmuxPrefix = sanitizeTmuxName(host.tmuxPrefix ?? "codex-mux");
    const tmuxName = sanitizeTmuxName(`${tmuxPrefix}-${host.id}-${sanitizeId(displayName)}-${id}`);
    const resumeMemory = input.resumeMode !== "fresh" && explicitSessionName && isCodexTmuxAdapter(host.adapter)
      ? this.options.sessionStore?.getAvailableResumeMemory(host.id, cwd, explicitSessionName) ?? null
      : null;
    const resumeLaunch = this.resumeLaunchFromMemory(resumeMemory);

    const summary: SessionSummary = {
      id,
      name: displayName,
      hostId: host.id,
      hostLabel: host.label,
      cwd,
      tmuxName,
      adapter: host.adapter,
      status: "connecting",
      createdAt: now,
      updatedAt: now,
      isNamed: explicitSessionName !== null,
      startedWithResume: resumeLaunch !== undefined,
      resumeStatus: resumeMemory ? "available" : "none",
      ...this.resumeSummaryFields(resumeMemory)
    };

    const process = this.createProcess({
      sessionId: id,
      host,
      cwd,
      name: displayName,
      tmuxName,
      size: input.size,
      sshBatchMode: this.options.sshBatchMode,
      mode: "create-or-attach",
      ...(resumeLaunch === undefined ? {} : {
        resumeStrategy: resumeLaunch.strategy,
        ...(resumeLaunch.strategy === "session-id" ? { resumeArg: resumeLaunch.resumeArg } : {})
      })
    });

    const managed: ManagedSession = {
      summary,
      process,
      clients: new Set([sender]),
      outputBuffer: "",
      explicitSessionName,
      saveCloseSequence: undefined,
      saveCloseRequestIds: new Set(),
      promptSendSequence: undefined,
      deleteAfterSaveRequestId: undefined,
      resumeMemory: resumeMemory ?? undefined,
      lastSize: cloneTerminalSize(input.size)
    };
    this.sessions.set(id, managed);
    this.bindProcess(managed);
    this.persist(managed.summary);

    const startedEventType = resumeLaunch === undefined ? "session.started_fresh" : "session.started_with_resume";
    this.options.auditLog.write({
      type: startedEventType,
      actor: input.actor,
      sessionId: id,
      hostId: host.id,
      cwd,
      adapter: host.adapter,
      result: "success",
      metadata: {
        tmuxName,
        resumeMode: input.resumeMode ?? "auto",
        ...redactedResumeMetadata(resumeMemory)
      }
    });

    this.options.auditLog.write({
      type: "session.created",
      actor: input.actor,
      sessionId: id,
      hostId: host.id,
      cwd,
      adapter: host.adapter,
      result: "success",
      metadata: { tmuxName, preflightSkipped: input.preflightSkipped === true, startedWithResume: resumeLaunch !== undefined }
    });

    managed.summary = { ...managed.summary, status: "connected", updatedAt: new Date().toISOString() };
    this.persist(managed.summary);

    return { ...managed.summary };
  }

  attach(sessionId: string, sender: ClientSender, size: TerminalSize): SessionSummary {
    assertRequiredTerminalSize(size);
    const managed = this.mustGet(sessionId);
    managed.clients.add(sender);
    if (!managed.process) {
      const host = this.options.hostRegistry.getEnabled(managed.summary.hostId);
      const cwd = this.options.hostRegistry.assertAllowedCwd(host, managed.summary.cwd);
      if (!isCodexTmuxAdapter(host.adapter)) {
        throw new Error(`Session cannot be reattached for adapter: ${host.adapter}`);
      }

      managed.summary = { ...this.withoutErrorMessage(managed.summary), status: "connecting", cwd, updatedAt: new Date().toISOString() };
      this.persist(managed.summary);
      managed.process = this.createProcess({
        sessionId: managed.summary.id,
        host,
        cwd,
        name: managed.summary.name,
        tmuxName: managed.summary.tmuxName,
        size,
        sshBatchMode: this.options.sshBatchMode,
        mode: "attach-existing"
      });
      managed.lastSize = cloneTerminalSize(size);
      this.bindProcess(managed);
    }
    this.resizeProcessIfChanged(managed, size);
    managed.summary = {
      ...this.withoutErrorMessage(managed.summary),
      status: managed.summary.status === "exited" ? "exited" : "connected",
      updatedAt: new Date().toISOString()
    };
    this.persist(managed.summary);
    if (managed.process) {
      this.options.auditLog.write({
        type: "session.attached",
        actor: "local-owner",
        sessionId,
        hostId: managed.summary.hostId,
        cwd: managed.summary.cwd,
        adapter: managed.summary.adapter,
        result: "success",
        metadata: { tmuxName: managed.summary.tmuxName }
      });
    }
    return { ...managed.summary };
  }

  detach(sessionId: string, sender: ClientSender): SessionSummary | null {
    const managed = this.sessions.get(sessionId);
    if (!managed) return null;
    managed.clients.delete(sender);
    if (managed.clients.size === 0 && managed.summary.status !== "exited" && managed.summary.status !== "saving-resume" && managed.process) {
      this.markDetached(managed, "client_detach");
    }
    return { ...managed.summary };
  }

  detachSender(sender: ClientSender): void {
    for (const managed of this.sessions.values()) {
      managed.clients.delete(sender);
      if (managed.clients.size === 0 && managed.summary.status !== "exited" && managed.summary.status !== "saving-resume" && managed.process) {
        this.markDetached(managed, "sender_closed");
      }
    }
  }

  write(sessionId: string, data: string): void {
    const managed = this.mustGet(sessionId);
    if (!managed.process) throw new Error(`Session is stale but not attached: ${sessionId}`);
    managed.process.write(data);
  }

  async sendPrompt(input: SendPromptInput): Promise<void> {
    if (typeof input.pressEnter !== "boolean") throw new Error("pressEnter must be a boolean");
    if (typeof input.bracketedPaste !== "boolean") throw new Error("bracketedPaste must be a boolean");
    if (typeof input.data !== "string") throw new Error("data is required");

    const managed = this.mustGet(input.sessionId);
    const normalizedData = input.data.replace(/\r\n?/g, "\n");
    const byteCount = Buffer.byteLength(normalizedData, "utf8");
    const lineCount = lineCountForPrompt(normalizedData);
    const metadata = {
      byteCount,
      lineCount,
      bracketedPaste: input.bracketedPaste,
      pressEnter: input.pressEnter
    };
    let ownedSequence: Promise<void> | undefined;

    try {
      if (normalizedData.includes("\u0000")) throw promptSendError("Prompt data cannot contain null bytes.", "null-byte");
      assertCanAcceptPrompt(managed, normalizedData, byteCount, this.promptPaste.maxBytes);
      if (managed.promptSendSequence) {
        throw promptSendError("Another prompt send is already in progress for this session.", "concurrent-send");
      }

      const sequence = this.runPromptSendSequence(managed, normalizedData, byteCount, input);
      managed.promptSendSequence = sequence;
      ownedSequence = sequence;
      await sequence;
      this.options.auditLog.write({
        type: "session.prompt_send",
        actor: input.actor,
        sessionId: managed.summary.id,
        hostId: managed.summary.hostId,
        cwd: managed.summary.cwd,
        adapter: managed.summary.adapter,
        result: "success",
        metadata
      });
    } catch (error) {
      this.options.auditLog.write({
        type: "session.prompt_send",
        actor: input.actor,
        sessionId: managed.summary.id,
        hostId: managed.summary.hostId,
        cwd: managed.summary.cwd,
        adapter: managed.summary.adapter,
        result: "failure",
        metadata: {
          ...metadata,
          errorCategory: promptSendErrorCategory(error)
        }
      });
      throw error;
    } finally {
      if (ownedSequence && managed.promptSendSequence === ownedSequence) managed.promptSendSequence = undefined;
    }
  }

  async savePromptSpecificationAndSendReference(input: SavePromptSpecificationAndSendReferenceInput): Promise<SavedSpecificationSummary> {
    if (typeof input.referenceInstruction !== "string" || input.referenceInstruction.trim().length === 0) {
      throw new Error("Reference instruction is required.");
    }
    const managed = this.mustGet(input.sessionId);
    const savedSpecification = this.specificationFiles.save({
      session: managed.summary,
      prompt: input.data,
      destinationDirectory: input.destinationDirectory,
      filename: input.filename,
      actor: input.actor
    });

    try {
      await this.sendPrompt({
        sessionId: input.sessionId,
        data: input.referenceInstruction,
        actor: input.actor,
        pressEnter: input.pressEnter,
        bracketedPaste: input.bracketedPaste,
        ...(input.onProgress ? { onProgress: input.onProgress } : {})
      });
    } catch (error) {
      throw new SavedSpecificationReferenceSendError(
        `Specification saved to ${savedSpecification.relativePath}, but terminal delivery failed: ${error instanceof Error ? error.message : String(error)}`,
        savedSpecification
      );
    }

    this.options.auditLog.write({
      type: "session.prompt_specification_saved",
      actor: input.actor,
      sessionId: managed.summary.id,
      hostId: managed.summary.hostId,
      cwd: managed.summary.cwd,
      adapter: managed.summary.adapter,
      result: "success",
      metadata: {
        relativePath: savedSpecification.relativePath,
        bytesWritten: savedSpecification.bytesWritten
      }
    });

    return savedSpecification;
  }

  resize(sessionId: string, size: TerminalSize): void {
    if (!isTerminalSize(size)) return;
    this.resizeProcessIfChanged(this.mustGet(sessionId), size);
  }

  terminate(sessionId: string, actor: string): SessionSummary {
    const managed = this.mustGet(sessionId);
    if (!managed.process) throw new Error(`Stale session must be attached before it can be terminated: ${sessionId}`);
    managed.saveCloseRequestIds.clear();
    managed.promptSendSequence = undefined;
    managed.deleteAfterSaveRequestId = undefined;
    managed.process.kill();
    managed.summary = { ...managed.summary, status: "exited", updatedAt: new Date().toISOString() };
    this.persist(managed.summary);
    this.options.auditLog.write({
      type: "session.terminated",
      actor,
      sessionId,
      hostId: managed.summary.hostId,
      cwd: managed.summary.cwd,
      adapter: managed.summary.adapter,
      result: "success",
      metadata: { tmuxName: managed.summary.tmuxName }
    });
    return { ...managed.summary };
  }

  requestSaveAndClose(sessionId: string, actor: string, requestId: string, options: { deleteAfterSave?: boolean } = {}): SessionSummary {
    const managed = this.mustGet(sessionId);
    if (!managed.process) throw new Error(`Session must be attached before it can be saved and closed: ${sessionId}`);
    if (managed.summary.status === "saving-resume") {
      managed.saveCloseRequestIds.add(requestId);
      if (options.deleteAfterSave) managed.deleteAfterSaveRequestId = requestId;
      return { ...managed.summary };
    }

    managed.saveCloseRequestIds.add(requestId);
    if (options.deleteAfterSave) managed.deleteAfterSaveRequestId = requestId;
    managed.summary = {
      ...this.withoutErrorMessage(managed.summary),
      status: "saving-resume",
      resumeStatus: "saving",
      updatedAt: new Date().toISOString()
    };
    this.persist(managed.summary);
    this.broadcast(sessionId, { type: "sessionUpdated", session: { ...managed.summary } });
    if (!managed.saveCloseSequence) {
      const sequence = this.runSaveCloseSequence(managed, actor);
      managed.saveCloseSequence = sequence;
      void sequence.finally(() => {
        if (managed.saveCloseSequence === sequence) managed.saveCloseSequence = undefined;
      });
    }
    this.options.auditLog.write({
      type: "session.save_close.requested",
      actor,
      sessionId,
      hostId: managed.summary.hostId,
      cwd: managed.summary.cwd,
      adapter: managed.summary.adapter,
      result: "success",
      metadata: { tmuxName: managed.summary.tmuxName, deleteAfterSave: options.deleteAfterSave === true }
    });

    return { ...managed.summary };
  }

  requestSaveAndCloseActive(actor: string, requestPrefix = `save-stop-${Date.now()}`): SaveAndCloseActiveResult {
    const requested: string[] = [];
    const skipped: Array<{ sessionId: string; reason: string }> = [];
    for (const [sessionId, managed] of this.sessions) {
      if (!isCodexTmuxAdapter(managed.summary.adapter)) {
        skipped.push({ sessionId, reason: "not-codex-tmux" });
        continue;
      }
      if (!managed.process) {
        skipped.push({ sessionId, reason: "not-attached" });
        continue;
      }
      if (!["connecting", "connected", "saving-resume"].includes(managed.summary.status)) {
        skipped.push({ sessionId, reason: `status-${managed.summary.status}` });
        continue;
      }
      this.requestSaveAndClose(sessionId, actor, `${requestPrefix}-${sessionId}`);
      requested.push(sessionId);
    }

    this.options.auditLog.write({
      type: "session.save_close_active.requested",
      actor,
      result: "success",
      metadata: { requested, skipped }
    });
    return { requested, skipped };
  }

  deleteSession(sessionId: string, actor: string, mode: "delete-card" | "save-close-delete", requestId: string): { deleted: boolean; session?: SessionSummary } {
    const managed = this.mustGet(sessionId);
    if (mode === "save-close-delete" && managed.process && ["connecting", "connected", "saving-resume"].includes(managed.summary.status)) {
      return {
        deleted: false,
        session: this.requestSaveAndClose(sessionId, actor, requestId, { deleteAfterSave: true })
      };
    }

    managed.saveCloseRequestIds.clear();
    managed.promptSendSequence = undefined;
    managed.deleteAfterSaveRequestId = undefined;
    managed.clients.clear();
    managed.process?.dispose();
    stopLocalAppServerTelemetry(sessionId);
    managed.process = null;
    managed.summary = { ...managed.summary, status: "deleted", updatedAt: new Date().toISOString() };
    this.sessions.delete(sessionId);
    this.options.sessionStore?.deleteSession(sessionId);
    this.options.auditLog.write({
      type: "session.deleted",
      actor,
      sessionId,
      hostId: managed.summary.hostId,
      cwd: managed.summary.cwd,
      adapter: managed.summary.adapter,
      result: "success",
      metadata: { tmuxName: managed.summary.tmuxName, mode }
    });
    return { deleted: true };
  }

  clearFailedSessions(actor: string): string[] {
    return this.clearSessionsByStatus(actor, ["error"], "session.clear_failed");
  }

  clearEndedSessions(actor: string): string[] {
    return this.clearSessionsByStatus(actor, ["error", "exited"], "session.clear_ended");
  }

  clearNotCapturedResumeMemory(actor: string): CodexResumeMemory[] {
    const memories = this.options.sessionStore?.clearNotCapturedResumeMemory() ?? [];
    if (memories.length > 0) {
      this.options.auditLog.write({
        type: "session.resume.not_captured_cleared",
        actor,
        result: "success",
        metadata: { count: memories.length, ids: memories.map((memory) => memory.id) }
      });
    }
    return memories.map(safeResumeMemoryForClient);
  }

  forgetResumeMemory(input: { hostId: string; cwd: string; sessionName: string; actor: string }): CodexResumeMemory | null {
    const host = this.options.hostRegistry.getEnabled(input.hostId);
    const cwd = this.options.hostRegistry.assertAllowedCwd(host, input.cwd);
    const sessionName = normalizeResumeSessionName(input.sessionName);
    if (!sessionName) throw new Error("sessionName is required to forget resume memory");
    const memory = this.options.sessionStore?.forgetResumeMemory(host.id, cwd, sessionName) ?? null;
    if (memory) {
      this.options.auditLog.write({
        type: "session.resume.forgotten",
        actor: input.actor,
        hostId: host.id,
        cwd,
        adapter: host.adapter,
        result: "success",
        metadata: redactedResumeMetadata(memory)
      });
      this.updateSessionsForResumeMemory(memory);
    }
    return memory;
  }

  importExternalResumeMemory(input: ImportExternalResumeInput): CodexResumeMemory {
    if (!this.options.sessionStore) throw new Error("resume memory persistence is not configured");
    const host = this.options.hostRegistry.getEnabled(input.hostId);
    const cwd = this.options.hostRegistry.assertAllowedCwd(host, input.cwd);
    const sessionName = normalizeResumeSessionName(input.sessionName);
    if (!sessionName) throw new Error("sessionName is required to import resume memory");
    const parsed = parseExternalCodexSessionId(input.sessionId ?? input.pastedResumeCommand);
    const existing = this.options.sessionStore.getResumeMemory(host.id, cwd, sessionName);
    if (existing?.status === "available" && input.overwrite !== true) {
      throw new Error("Resume memory already exists for this target, cwd, and session name. Set overwrite=true to replace it.");
    }

    const now = new Date().toISOString();
    const note = normalizeResumeNote(input.note);
    const memory: CodexResumeMemory = {
      id: existing?.id ?? resumeMemoryId({ hostId: host.id, cwd, sessionName }),
      hostId: host.id,
      cwd,
      sessionName,
      strategy: "session-id",
      resumeArg: parsed.resumeArg,
      resumeArgPreview: parsed.resumeArgPreview,
      displayResumeCommand: parsed.displayResumeCommand,
      importedAt: now,
      source: input.source ?? "external-import",
      status: "available",
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      codexCommand: host.codexCommand,
      ...(note ? { note } : {})
    };
    const saved = this.options.sessionStore.upsertResumeMemory(memory);
    this.updateSessionsForResumeMemory(saved);
    this.options.auditLog.write({
      type: existing ? "session.resume.overwritten" : "session.resume.imported",
      actor: input.actor,
      hostId: host.id,
      cwd,
      adapter: host.adapter,
      result: "success",
      metadata: redactedResumeMetadata(saved)
    });
    return safeResumeMemoryForClient(saved);
  }

  private clearSessionsByStatus(actor: string, statuses: SessionSummary["status"][], auditType: string): string[] {
    const sessionIds: string[] = [];
    for (const [sessionId, managed] of this.sessions) {
      if (!statuses.includes(managed.summary.status)) continue;
      sessionIds.push(sessionId);
      managed.clients.clear();
      managed.saveCloseRequestIds.clear();
      managed.promptSendSequence = undefined;
      managed.deleteAfterSaveRequestId = undefined;
      managed.process?.dispose();
      managed.process = null;
      this.sessions.delete(sessionId);
    }

    const persistedDeleted = this.options.sessionStore?.deleteSessionsByStatus(statuses) ?? sessionIds.length;
    this.options.auditLog.write({
      type: auditType,
      actor,
      result: "success",
      metadata: { sessionIds, persistedDeleted }
    });

    return sessionIds;
  }

  close(): void {
    if (this.idleTimer) clearInterval(this.idleTimer);
    for (const managed of this.sessions.values()) {
      managed.clients.clear();
      managed.saveCloseRequestIds.clear();
      managed.promptSendSequence = undefined;
      managed.deleteAfterSaveRequestId = undefined;
      const process = managed.process;
      if (!process) continue;

      managed.process = null;
      process.dispose();
      if (managed.summary.status === "exited") continue;

      const status = isCodexTmuxAdapter(managed.summary.adapter) ? "detached" : "exited";
      managed.summary = { ...managed.summary, status, updatedAt: new Date().toISOString() };
      this.persist(managed.summary);
      this.options.auditLog.write({
        type: "session.detached",
        actor: "system",
        sessionId: managed.summary.id,
        hostId: managed.summary.hostId,
        cwd: managed.summary.cwd,
        adapter: managed.summary.adapter,
        result: "success",
        metadata: { reason: "server_close", tmuxName: managed.summary.tmuxName }
      });
    }
  }

  hello(): ServerToClientMessage {
    return {
      type: "hello",
      protocolVersion: PROTOCOL_VERSION,
      serverTime: new Date().toISOString(),
      hosts: this.options.hostRegistry.list(),
      sessions: this.list(),
      resumeMemory: this.listResumeMemory(),
      maxLiveSessions: this.maxLiveSessions,
      promptThresholds: this.promptThresholds,
      codexContext: unavailableCodexContext(),
      terminalLayout: this.terminalLayout,
      usageMetrics: this.usageMetrics()
    };
  }

  private mustGet(sessionId: string): ManagedSession {
    const managed = this.sessions.get(sessionId);
    if (!managed) throw new Error(`Unknown session id: ${sessionId}`);
    return managed;
  }

  private activeSessionCount(hostId?: string): number {
    let count = 0;
    for (const managed of this.sessions.values()) {
      if (hostId && managed.summary.hostId !== hostId) continue;
      if (!["exited", "error", "deleted"].includes(managed.summary.status)) count += 1;
    }
    return count;
  }

  private liveSessionCount(hostId?: string): number {
    let count = 0;
    for (const managed of this.sessions.values()) {
      if (hostId && managed.summary.hostId !== hostId) continue;
      // Live workbench sessions are sessions that can actively hold one of the
      // configured visible terminal slots: connecting, connected, saving-resume,
      // and detached/recoverable. Stale rows remain recoverable after restart,
      // but their remote live state is unknown until the owner attaches. Exited,
      // error, and deleted rows do not consume live slots.
      if (["connecting", "connected", "saving-resume", "detached"].includes(managed.summary.status)) count += 1;
    }
    return count;
  }

  private broadcast(sessionId: string, message: ServerToClientMessage): void {
    const managed = this.sessions.get(sessionId);
    if (!managed) return;
    for (const send of managed.clients) send(message);
  }

  private restoreStaleSessions(): void {
    const rows = this.options.sessionStore?.listStaleSessions() ?? [];
    for (const row of rows) {
      try {
        const host = this.options.hostRegistry.getEnabled(row.hostId);
        const cwd = this.options.hostRegistry.assertAllowedCwd(host, row.cwd);
        if (!isCodexTmuxAdapter(host.adapter)) continue;

        const now = new Date().toISOString();
        const summary: SessionSummary = {
          id: row.id,
          name: row.name,
          hostId: host.id,
          hostLabel: host.label,
          cwd,
          tmuxName: row.tmuxName,
          adapter: host.adapter,
          status: "stale",
          createdAt: row.createdAt,
          updatedAt: now,
          exitCode: row.exitCode,
          exitSignal: row.exitSignal,
          errorMessage: row.adapter === "local-tmux-codex"
            ? "Local tmux process state is unknown after backend restart. Attach to reconnect to the known tmux session."
            : "Local SSH process state is unknown after backend restart. Attach to reconnect to the known tmux session."
        };
        this.sessions.set(row.id, {
          summary,
          process: null,
          clients: new Set(),
          outputBuffer: "",
          explicitSessionName: normalizeResumeSessionName(row.name),
          saveCloseSequence: undefined,
          saveCloseRequestIds: new Set(),
          promptSendSequence: undefined,
          deleteAfterSaveRequestId: undefined,
          resumeMemory: undefined,
          lastSize: undefined
        });
        this.persist(summary);
      } catch (error) {
        this.options.auditLog.write({
          type: "session.restore.skipped",
          actor: "system",
          sessionId: row.id,
          hostId: row.hostId,
          cwd: row.cwd,
          adapter: row.adapter,
          result: "skipped",
          metadata: { reason: error instanceof Error ? error.message : String(error) }
        });
      }
    }
  }

  private bindProcess(managed: ManagedSession): void {
    const process = managed.process;
    if (!process) return;
    const sessionId = managed.summary.id;

    process.onData((data) => {
      managed.outputBuffer = appendRollingOutputBuffer(managed.outputBuffer, data);
      this.broadcast(sessionId, { type: "output", sessionId, data });
    });
    process.onExit((exit) => {
      this.handleProcessExit(managed, process, exit);
    });
    process.onStructuredEvent?.((event) => {
      if (event.method === "promptopus/telemetry/state") {
        const details = event.details && typeof event.details === "object" ? event.details as { state?: unknown; reason?: unknown; transport?: unknown } : {};
        const state = details.state;
        if (state === "connecting" || state === "connected" || state === "disconnected") {
          managed.summary = {
            ...managed.summary,
            telemetry: {
              state,
              transport: details.transport === "ssh" ? "ssh" : "local",
              lastEventAt: new Date().toISOString(),
              ...(typeof details.reason === "string" ? { failureReason: details.reason } : {})
            }
          };
          this.persist(managed.summary);
          this.broadcast(sessionId, { type: "sessionUpdated", session: { ...managed.summary } });
        }
        return;
      }
      if (event.method === "promptopus/telemetry/mapped") {
        const threadId = telemetryThreadId(event.details);
        if (!threadId) return;
        this.usageTelemetry.mapSessionToThread(sessionId, threadId);
        managed.summary = { ...managed.summary, telemetry: { state: "connected", threadId, transport: managed.summary.adapter === "ssh-tmux-codex" ? "ssh" : "local", lastEventAt: new Date().toISOString() } };
        this.persist(managed.summary);
        this.broadcast(sessionId, { type: "sessionUpdated", session: { ...managed.summary } });
        this.broadcast(sessionId, { type: "usageMetricsUpdated", usageMetrics: this.usageMetrics() });
        return;
      }
      const changed = this.usageTelemetry.handleStructuredEvent(sessionId, event);
      if (changed) this.broadcast(sessionId, { type: "usageMetricsUpdated", usageMetrics: this.usageMetrics() });
    });
  }

  private async runPromptSendSequence(
    managed: ManagedSession,
    normalizedData: string,
    totalBytes: number,
    input: SendPromptInput
  ): Promise<void> {
    const process = managed.process;
    if (!process) throw promptSendError("Attach this session before sending a prompt.", "not-attached");

    let sentBytes = 0;
    const write = (data: string) => {
      if (managed.process !== process) throw promptSendError("Session closed while sending prompt.", "session-closed");
      process.write(data);
    };

    if (input.bracketedPaste) write("\x1b[200~");

    for (const chunk of utf8StringChunks(normalizedData, this.promptPaste.chunkBytes)) {
      write(chunk);
      sentBytes += Buffer.byteLength(chunk, "utf8");
      input.onProgress?.({ sentBytes, totalBytes });
      if (this.promptPaste.chunkDelayMs > 0 && sentBytes < totalBytes) {
        await delay(this.promptPaste.chunkDelayMs);
      }
    }

    if (input.bracketedPaste) write("\x1b[201~");
    if (input.pressEnter) write("\r");
    input.onProgress?.({ sentBytes: totalBytes, totalBytes });
  }

  private async runSaveCloseSequence(managed: ManagedSession, actor: string): Promise<void> {
    const deadline = Date.now() + this.saveCloseTimeoutMs;
    await this.sendCodexExitCommand(managed, "/quit");
    await this.waitForSaveCloseCompletion(managed, this.firstExitWaitMs());
    if (!this.isStillSaving(managed)) return;

    await this.sendCodexExitCommand(managed, "/exit");
    await this.waitForSaveCloseCompletion(managed, Math.max(0, deadline - Date.now()));
    if (!this.isStillSaving(managed)) return;

    const reason = "Codex did not exit after /quit or /exit.";
    const memory = this.persistNotCapturedResume(managed, reason);
    managed.summary = {
      ...managed.summary,
      status: "connected",
      resumeStatus: "not-captured",
      errorMessage: "Codex did not exit after /quit or /exit. You can attach and exit manually, or force kill.",
      updatedAt: new Date().toISOString()
    };
    this.persist(managed.summary);
    this.broadcast(managed.summary.id, { type: "sessionUpdated", session: { ...managed.summary } });
    if (memory) this.broadcast(managed.summary.id, { type: "resumeMemoryUpdated", memory: safeResumeMemoryForClient(memory) });
    this.finishSaveCloseRequests(managed, false, "Codex did not exit after /quit or /exit.", memory);
    managed.deleteAfterSaveRequestId = undefined;
    void actor;
  }

  private async sendCodexExitCommand(managed: ManagedSession, command: "/quit" | "/exit"): Promise<void> {
    const process = managed.process;
    if (!process) return;
    const sentByControlPath = await process.sendSaveCloseCommand?.(command);
    if (sentByControlPath) return;
    if (managed.process === process) process.write(`${command}\r`);
  }

  private async waitForSaveCloseCompletion(managed: ManagedSession, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (this.isStillSaving(managed) && Date.now() < deadline) {
      const process = managed.process;
      if (!process) return;
      if (process.isSessionRunning) {
        const running = await process.isSessionRunning();
        if (!running && this.isStillSaving(managed)) {
          this.handleProcessExit(managed, process, { exitCode: 0, signal: null });
          return;
        }
      }
      await delay(Math.min(SAVE_CLOSE_POLL_INTERVAL_MS, Math.max(1, deadline - Date.now())));
    }
  }

  private firstExitWaitMs(): number {
    if (this.saveCloseTimeoutMs < 3_000) return Math.max(10, Math.floor(this.saveCloseTimeoutMs / 3));
    return Math.min(5_000, Math.max(1_000, Math.floor(this.saveCloseTimeoutMs / 3)));
  }

  private isStillSaving(managed: ManagedSession): boolean {
    return this.sessions.get(managed.summary.id) === managed && managed.summary.status === "saving-resume";
  }

  private handleProcessExit(managed: ManagedSession, process: TerminalProcess, exit: { exitCode: number | null; signal: string | null }): void {
    if (managed.process !== process) return;
    managed.process = null;
    managed.promptSendSequence = undefined;
    const status = exit.exitCode === 0 ? "exited" : "error";
    const memory = this.captureResumeOnExit(managed, exit.exitCode);
    const resumeStatus =
      memory?.status === "available"
        ? "available"
        : memory?.status === "not-captured"
          ? "not-captured"
          : managed.summary.resumeStatus ?? "none";
    managed.summary = {
      ...managed.summary,
      status,
      updatedAt: new Date().toISOString(),
      exitCode: exit.exitCode,
      exitSignal: exit.signal,
      resumeStatus,
      ...this.resumeSummaryFields(memory),
      ...(status === "error" ? { errorMessage: `Process exited with code ${exit.exitCode}` } : {})
    };
    this.persist(managed.summary);
    this.broadcast(managed.summary.id, { type: "sessionClosed", sessionId: managed.summary.id, exitCode: exit.exitCode, exitSignal: exit.signal });
    this.broadcast(managed.summary.id, { type: "sessionUpdated", session: { ...managed.summary } });
    if (memory) this.broadcast(managed.summary.id, { type: "resumeMemoryUpdated", memory: safeResumeMemoryForClient(memory) });

    const saveSucceeded = memory?.status === "available";
    this.finishSaveCloseRequests(managed, saveSucceeded, saveCloseResultMessage(memory), memory);
    const deleteAfterSaveRequestId = managed.deleteAfterSaveRequestId;
    managed.deleteAfterSaveRequestId = undefined;
    if (deleteAfterSaveRequestId && saveSucceeded) {
      const senders = [...managed.clients];
      this.deleteSession(managed.summary.id, "local-owner", "delete-card", deleteAfterSaveRequestId);
      for (const send of senders) send({ type: "sessionDeleted", requestId: deleteAfterSaveRequestId, sessionId: managed.summary.id });
    }
    this.options.auditLog.write({
      type: "session.exited",
      actor: "system",
      sessionId: managed.summary.id,
      hostId: managed.summary.hostId,
      cwd: managed.summary.cwd,
      adapter: managed.summary.adapter,
      result: exit.exitCode === 0 ? "success" : "failure",
      metadata: { exitCode: exit.exitCode, signal: exit.signal }
    });
  }

  private finishSaveCloseRequests(managed: ManagedSession, ok: boolean, message: string, memory: CodexResumeMemory | null | undefined): void {
    for (const requestId of managed.saveCloseRequestIds) {
      this.broadcast(managed.summary.id, {
        type: "saveAndCloseResult",
        requestId,
        sessionId: managed.summary.id,
        ok,
        message,
        ...(memory ? { memory: safeResumeMemoryForClient(memory) } : {})
      });
    }
    managed.saveCloseRequestIds.clear();
  }

  private createProcess(input: TerminalProcessFactoryInput): TerminalProcess {
    if (this.options.processFactory) return this.options.processFactory(input);
    if (input.host.adapter === "mock") return new MockTerminalProcess(input.name, input.cwd);
    if (input.host.adapter === "ssh-tmux-codex" || input.host.adapter === "local-tmux-codex") {
      if (input.resumeStrategy === "session-id" && !input.resumeArg) throw new Error("resumeArg is required for session-id resume");
      const resume = input.resumeStrategy === "session-id"
        ? { strategy: "session-id" as const, resumeArg: input.resumeArg as string }
        : input.resumeStrategy === "last-in-cwd"
          ? { strategy: "last-in-cwd" as const }
          : undefined;
      if (input.host.adapter === "local-tmux-codex") {
        return new LocalTmuxCodexProcess({
          host: input.host,
          cwd: input.cwd,
          tmuxName: input.tmuxName,
          cols: input.size.cols,
          rows: input.size.rows,
          mode: input.mode,
          ...(this.options.localAppServerTelemetry && input.mode === "create-or-attach" ? { telemetry: { sessionId: input.sessionId } } : {}),
          ...(resume === undefined ? {} : { resume }),
          localPathExtra: this.options.localPathExtra ?? "",
          ...(this.options.codexTui === undefined ? {} : { codexTui: this.options.codexTui })
        });
      }
      return new SshTmuxCodexProcess({
          host: input.host,
          cwd: input.cwd,
          tmuxName: input.tmuxName,
          cols: input.size.cols,
          rows: input.size.rows,
          sshBatchMode: input.sshBatchMode,
          mode: input.mode,
          ...(this.options.localAppServerTelemetry && input.mode === "create-or-attach" ? { telemetry: { sessionId: input.sessionId } } : {}),
          ...(this.options.codexTui === undefined ? {} : { codexTui: this.options.codexTui }),
          ...(resume === undefined ? {} : { resume })
        });
    }
    throw new Error(`Unsupported terminal adapter: ${input.host.adapter}`);
  }

  private persist(summary: SessionSummary): void {
    this.options.sessionStore?.upsertSession(summary);
  }

  private resizeProcessIfChanged(managed: ManagedSession, size: TerminalSize): void {
    if (!isTerminalSize(size)) return;
    if (!managed.process) return;
    if (terminalSizesEqual(managed.lastSize, size)) return;
    managed.lastSize = cloneTerminalSize(size);
    managed.process.resize(size.cols, size.rows);
  }

  private resumeLaunchFromMemory(memory: CodexResumeMemory | null | undefined): CodexResumeLaunch | undefined {
    if (!memory || memory.status !== "available") return undefined;
    if (memory.strategy === "last-in-cwd") return { strategy: "last-in-cwd" };
    if (memory.strategy === "session-id" && memory.resumeArg) return { strategy: "session-id", resumeArg: memory.resumeArg };
    return undefined;
  }

  private resumeSummaryFields(memory: CodexResumeMemory | null | undefined): Partial<SessionSummary> {
    if (!memory || memory.status !== "available") return {};
    return {
      resumeMemoryId: memory.id,
      resumeStrategy: memory.strategy,
      ...(memory.resumeArgPreview ? { resumeArgPreview: memory.resumeArgPreview } : {}),
      ...(memory.displayResumeCommand ? { displayResumeCommand: memory.displayResumeCommand } : {})
    };
  }

  private captureResumeOnExit(managed: ManagedSession, exitCode: number | null): CodexResumeMemory | null {
    if (!isCodexTmuxAdapter(managed.summary.adapter)) return null;
    if (!managed.explicitSessionName) return null;
    if (managed.summary.adapter === "local-tmux-codex" && exitCode !== 0) return null;
    const parsed = parseCodexResumeOutput(managed.outputBuffer);
    const now = new Date().toISOString();
    const id = resumeMemoryId({
      hostId: managed.summary.hostId,
      cwd: managed.summary.cwd,
      sessionName: managed.explicitSessionName
    });

    const codexCommand = this.hostCodexCommand(managed.summary.hostId);
    if (!parsed && exitCode !== 0) {
      return this.persistNotCapturedResume(managed, "Codex exited with an error before resume memory could be saved.");
    }
    const lastInCwd = codexResumeLastMemoryMetadata();
    const strategy = parsed ? "session-id" : "last-in-cwd";
    const displayResumeCommand = parsed ? parsed.displayResumeCommand : lastInCwd.displayResumeCommand;
    const memory: CodexResumeMemory = {
      id,
      hostId: managed.summary.hostId,
      cwd: managed.summary.cwd,
      sessionName: managed.explicitSessionName,
      strategy,
      ...(parsed ? { resumeArg: parsed.resumeArg, resumeArgPreview: parsed.resumeArgPreview } : {}),
      displayResumeCommand,
      ...(parsed ? { capturedAt: now } : { savedAt: now }),
      sourceSessionId: managed.summary.id,
      tmuxName: managed.summary.tmuxName,
      status: "available",
      source: "captured",
      createdAt: managed.resumeMemory?.createdAt ?? now,
      updatedAt: now,
      ...(codexCommand === undefined ? {} : { codexCommand })
    };
    const saved = this.options.sessionStore?.upsertResumeMemory(memory) ?? memory;
    managed.resumeMemory = saved;
    this.options.auditLog.write({
      type: "session.resume.captured",
      actor: "system",
      sessionId: managed.summary.id,
      hostId: managed.summary.hostId,
      cwd: managed.summary.cwd,
      adapter: managed.summary.adapter,
      result: "success",
      metadata: redactedResumeMetadata(saved)
    });
    return saved;
  }

  private persistNotCapturedResume(managed: ManagedSession, reason: string): CodexResumeMemory | null {
    if (!isCodexTmuxAdapter(managed.summary.adapter)) return null;
    if (!managed.explicitSessionName) return null;
    const now = new Date().toISOString();
    const existing = this.options.sessionStore?.getResumeMemory(managed.summary.hostId, managed.summary.cwd, managed.explicitSessionName) ?? null;
    const codexCommand = this.hostCodexCommand(managed.summary.hostId);
    const memory: CodexResumeMemory = {
      id: existing?.id ?? resumeMemoryId({
        hostId: managed.summary.hostId,
        cwd: managed.summary.cwd,
        sessionName: managed.explicitSessionName
      }),
      hostId: managed.summary.hostId,
      cwd: managed.summary.cwd,
      sessionName: managed.explicitSessionName,
      strategy: "unavailable",
      sourceSessionId: managed.summary.id,
      tmuxName: managed.summary.tmuxName,
      status: "not-captured",
      source: "captured",
      reason,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      ...(codexCommand === undefined ? {} : { codexCommand })
    };
    const saved = this.options.sessionStore?.upsertResumeMemory(memory) ?? memory;
    managed.resumeMemory = saved;
    this.options.auditLog.write({
      type: "session.resume.not_captured",
      actor: "system",
      sessionId: managed.summary.id,
      hostId: managed.summary.hostId,
      cwd: managed.summary.cwd,
      adapter: managed.summary.adapter,
      result: "failure",
      metadata: { reason, ...redactedResumeMetadata(saved) }
    });
    return saved;
  }

  private updateSessionsForResumeMemory(memory: CodexResumeMemory): void {
    for (const managed of this.sessions.values()) {
      if (
        managed.summary.hostId !== memory.hostId ||
        managed.summary.cwd !== memory.cwd ||
        managed.explicitSessionName !== memory.sessionName
      ) {
        continue;
      }
      managed.resumeMemory = memory;
      const {
        resumeArgPreview: _resumeArgPreview,
        resumeMemoryId: _resumeMemoryId,
        resumeStrategy: _resumeStrategy,
        displayResumeCommand: _displayResumeCommand,
        ...summaryWithoutResume
      } = managed.summary;
      managed.summary = {
        ...summaryWithoutResume,
        resumeStatus: memory.status === "available" ? "available" : memory.status === "not-captured" ? "not-captured" : "none",
        ...this.resumeSummaryFields(memory),
        updatedAt: new Date().toISOString()
      };
      this.broadcast(managed.summary.id, { type: "sessionUpdated", session: { ...managed.summary } });
    }
  }

  private hostCodexCommand(hostId: string): string | undefined {
    try {
      return this.options.hostRegistry.getEnabled(hostId).codexCommand;
    } catch {
      return undefined;
    }
  }

  private markDetached(managed: ManagedSession, reason: string): void {
    managed.summary = { ...managed.summary, status: "detached", updatedAt: new Date().toISOString() };
    this.persist(managed.summary);
    this.options.auditLog.write({
      type: "session.detached",
      actor: "local-owner",
      sessionId: managed.summary.id,
      hostId: managed.summary.hostId,
      cwd: managed.summary.cwd,
      adapter: managed.summary.adapter,
      result: "success",
      metadata: { reason, tmuxName: managed.summary.tmuxName }
    });
  }

  private expireIdleSessions(): void {
    const now = Date.now();
    for (const managed of this.sessions.values()) {
      if (managed.summary.status !== "detached" || !managed.process) continue;
      const updatedAt = Date.parse(managed.summary.updatedAt);
      if (!Number.isFinite(updatedAt) || now - updatedAt < this.options.idleTimeoutMs) continue;

      const process = managed.process;
      managed.process = null;
      process.dispose();
      managed.summary = {
        ...managed.summary,
        status: isCodexTmuxAdapter(managed.summary.adapter) ? "stale" : "exited",
        updatedAt: new Date().toISOString(),
        ...(isCodexTmuxAdapter(managed.summary.adapter)
          ? { errorMessage: managed.summary.adapter === "local-tmux-codex"
              ? "Local tmux process was disposed after the idle timeout. Attach to reconnect to the known tmux session."
              : "Local SSH process was disposed after the idle timeout. Attach to reconnect to the known tmux session." }
          : {})
      };
      this.persist(managed.summary);
      this.options.auditLog.write({
        type: "session.detached",
        actor: "system",
        sessionId: managed.summary.id,
        hostId: managed.summary.hostId,
        cwd: managed.summary.cwd,
        adapter: managed.summary.adapter,
        result: "success",
        metadata: { reason: "idle_timeout", tmuxName: managed.summary.tmuxName }
      });
    }
  }

  private withoutErrorMessage(summary: SessionSummary): SessionSummary {
    const { errorMessage: _errorMessage, ...rest } = summary;
    return rest;
  }
}

function isCodexTmuxAdapter(adapter: SessionSummary["adapter"]): boolean {
  return adapter === "ssh-tmux-codex" || adapter === "local-tmux-codex";
}

function assertCanAcceptPrompt(managed: ManagedSession, normalizedData: string, byteCount: number, maxBytes: number): void {
  if (!managed.process) throw promptSendError("Attach this session before sending a prompt.", "not-attached");
  if (managed.summary.status === "detached" || managed.summary.status === "stale") {
    throw promptSendError("Attach this session before sending a prompt.", "not-attached");
  }
  if (managed.summary.status === "saving-resume") {
    throw promptSendError("Session is already saving resume memory.", "saving-resume");
  }
  if (managed.summary.status === "exited" || managed.summary.status === "deleted") {
    throw promptSendError("Session is not running.", "not-running");
  }
  if (managed.summary.status === "error") {
    throw promptSendError("Session is in an error state and cannot accept input.", "error-state");
  }
  if (byteCount === 0 || normalizedData.trim().length === 0) throw promptSendError("Prompt data is required.", "empty-data");
  if (byteCount > maxBytes) throw promptSendError(`Prompt data exceeds ${maxBytes} bytes.`, "too-large");
}

function* utf8StringChunks(value: string, maxBytes: number): Generator<string> {
  let chunk = "";
  let chunkBytes = 0;

  for (const char of value) {
    if (char === "\u0000") throw promptSendError("Prompt data cannot contain null bytes.", "null-byte");
    const charBytes = Buffer.byteLength(char, "utf8");
    if (chunk && chunkBytes + charBytes > maxBytes) {
      yield chunk;
      chunk = "";
      chunkBytes = 0;
    }
    chunk += char;
    chunkBytes += charBytes;
  }

  if (chunk) yield chunk;
}

function lineCountForPrompt(value: string): number {
  if (value.length === 0) return 0;
  return value.split("\n").length;
}

function promptSendError(message: string, category: string): Error {
  const error = new Error(message);
  (error as Error & { category?: string }).category = category;
  return error;
}

function promptSendErrorCategory(error: unknown): string {
  if (error && typeof error === "object" && typeof (error as { category?: unknown }).category === "string") {
    return (error as { category: string }).category;
  }
  return "unknown";
}

function safeResumeMemoryForClient(memory: CodexResumeMemory): CodexResumeMemory {
  const { resumeArg: _resumeArg, ...safe } = memory;
  if (memory.strategy === "session-id" && memory.resumeArgPreview) {
    return { ...safe, displayResumeCommand: `codex resume ${memory.resumeArgPreview}` };
  }
  return safe;
}

function telemetryThreadId(details: unknown): string | undefined {
  if (!details || typeof details !== "object") return undefined;
  const value = details as { threadId?: unknown };
  return typeof value.threadId === "string" && value.threadId.length > 0 ? value.threadId : undefined;
}

function normalizeResumeNote(note: string | undefined): string | undefined {
  const trimmed = note?.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim() ?? "";
  return trimmed.length === 0 ? undefined : trimmed.slice(0, 500);
}
