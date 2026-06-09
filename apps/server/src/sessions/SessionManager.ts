import { nanoid } from "nanoid";
import type { ServerToClientMessage, SessionSummary, TerminalSize } from "@codex-mux/shared/protocol";
import { PROTOCOL_VERSION } from "@codex-mux/shared/protocol";
import type { AuditLog } from "../db/auditLog.js";
import type { SessionStore } from "../db/sessionStore.js";
import type { HostRegistry } from "../config/hostRegistry.js";
import type { HostConfig } from "../config/hostRegistry.js";
import { sanitizeId, sanitizeTmuxName } from "../utils/safeNames.js";
import type { TerminalProcess } from "./TerminalProcess.js";
import { MockTerminalProcess } from "./adapters/MockTerminalAdapter.js";
import { SshTmuxCodexProcess, type SshTmuxStartMode } from "./adapters/SshTmuxCodexAdapter.js";

export type ClientSender = (message: ServerToClientMessage) => void;

interface ManagedSession {
  summary: SessionSummary;
  process: TerminalProcess | null;
  clients: Set<ClientSender>;
}

interface CreateSessionInput {
  hostId: string;
  cwd: string;
  name?: string;
  size: TerminalSize;
  actor: string;
}

export interface SessionManagerOptions {
  hostRegistry: HostRegistry;
  auditLog: AuditLog;
  sessionStore?: SessionStore;
  sshBatchMode: boolean;
  maxSessions: number;
  maxSessionsPerHost: number;
  idleTimeoutMs: number;
  processFactory?: TerminalProcessFactory;
}

export interface TerminalProcessFactoryInput {
  host: HostConfig;
  cwd: string;
  name: string;
  tmuxName: string;
  size: TerminalSize;
  sshBatchMode: boolean;
  mode: SshTmuxStartMode;
}

export type TerminalProcessFactory = (input: TerminalProcessFactoryInput) => TerminalProcess;

export class SessionManager {
  private readonly sessions = new Map<string, ManagedSession>();
  private readonly idleTimer: NodeJS.Timeout | undefined;

  constructor(private readonly options: SessionManagerOptions) {
    this.restoreStaleSessions();
    if (options.idleTimeoutMs > 0) {
      this.idleTimer = setInterval(() => this.expireIdleSessions(), Math.min(options.idleTimeoutMs, 60_000));
      this.idleTimer.unref();
    }
  }

  list(): SessionSummary[] {
    return [...this.sessions.values()].map((session) => ({ ...session.summary }));
  }

  create(input: CreateSessionInput, sender: ClientSender): SessionSummary {
    if (this.activeSessionCount() >= this.options.maxSessions) {
      throw new Error(`Session limit reached: maximum ${this.options.maxSessions} active sessions`);
    }

    const host = this.options.hostRegistry.getEnabled(input.hostId);
    if (this.activeSessionCount(host.id) >= this.options.maxSessionsPerHost) {
      throw new Error(`Session limit reached for host ${host.id}: maximum ${this.options.maxSessionsPerHost} active sessions`);
    }

    const cwd = this.options.hostRegistry.assertAllowedCwd(host, input.cwd);
    const id = nanoid(12);
    const now = new Date().toISOString();
    const displayName = input.name?.trim() || `${host.label} ${new Date().toLocaleTimeString()}`;
    const tmuxPrefix = sanitizeTmuxName(host.tmuxPrefix ?? "codex-mux");
    const tmuxName = sanitizeTmuxName(`${tmuxPrefix}-${host.id}-${sanitizeId(displayName)}-${id}`);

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
      updatedAt: now
    };

    const process = this.createProcess({
      host,
      cwd,
      name: displayName,
      tmuxName,
      size: input.size,
      sshBatchMode: this.options.sshBatchMode,
      mode: "create-or-attach"
    });

    const managed: ManagedSession = { summary, process, clients: new Set([sender]) };
    this.sessions.set(id, managed);
    this.bindProcess(managed);
    this.persist(managed.summary);

    this.options.auditLog.write({
      type: "session.created",
      actor: input.actor,
      sessionId: id,
      hostId: host.id,
      cwd,
      adapter: host.adapter,
      result: "success",
      metadata: { tmuxName }
    });

    managed.summary = { ...managed.summary, status: "connected", updatedAt: new Date().toISOString() };
    this.persist(managed.summary);

    return { ...summary };
  }

  attach(sessionId: string, sender: ClientSender, size: TerminalSize): SessionSummary {
    const managed = this.mustGet(sessionId);
    managed.clients.add(sender);
    if (!managed.process) {
      const host = this.options.hostRegistry.getEnabled(managed.summary.hostId);
      const cwd = this.options.hostRegistry.assertAllowedCwd(host, managed.summary.cwd);
      if (host.adapter !== "ssh-tmux-codex") {
        throw new Error(`Session cannot be reattached for adapter: ${host.adapter}`);
      }

      managed.summary = { ...this.withoutErrorMessage(managed.summary), status: "connecting", cwd, updatedAt: new Date().toISOString() };
      this.persist(managed.summary);
      managed.process = this.createProcess({
        host,
        cwd,
        name: managed.summary.name,
        tmuxName: managed.summary.tmuxName,
        size,
        sshBatchMode: this.options.sshBatchMode,
        mode: "attach-existing"
      });
      this.bindProcess(managed);
    }
    managed.process.resize(size.cols, size.rows);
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
    if (managed.clients.size === 0 && managed.summary.status !== "exited" && managed.process) {
      this.markDetached(managed, "client_detach");
    }
    return { ...managed.summary };
  }

  detachSender(sender: ClientSender): void {
    for (const managed of this.sessions.values()) {
      managed.clients.delete(sender);
      if (managed.clients.size === 0 && managed.summary.status !== "exited" && managed.process) {
        this.markDetached(managed, "sender_closed");
      }
    }
  }

  write(sessionId: string, data: string): void {
    const managed = this.mustGet(sessionId);
    if (!managed.process) throw new Error(`Session is stale but not attached: ${sessionId}`);
    managed.process.write(data);
  }

  resize(sessionId: string, size: TerminalSize): void {
    const managed = this.mustGet(sessionId);
    if (!managed.process) throw new Error(`Session is stale but not attached: ${sessionId}`);
    managed.process.resize(size.cols, size.rows);
  }

  terminate(sessionId: string, actor: string): SessionSummary {
    const managed = this.mustGet(sessionId);
    if (!managed.process) throw new Error(`Stale session must be attached before it can be terminated: ${sessionId}`);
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

  close(): void {
    if (this.idleTimer) clearInterval(this.idleTimer);
    for (const managed of this.sessions.values()) {
      managed.clients.clear();
      const process = managed.process;
      if (!process) continue;

      managed.process = null;
      process.dispose();
      if (managed.summary.status === "exited") continue;

      const status = managed.summary.adapter === "ssh-tmux-codex" ? "detached" : "exited";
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
      sessions: this.list()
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
      if (managed.summary.status !== "exited" && managed.summary.status !== "error") count += 1;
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
        if (host.adapter !== "ssh-tmux-codex") continue;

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
          errorMessage: "Local process state is unknown after backend restart. Attach to reconnect to the known tmux session."
        };
        this.sessions.set(row.id, { summary, process: null, clients: new Set() });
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

    process.onData((data) => this.broadcast(sessionId, { type: "output", sessionId, data }));
    process.onExit((exit) => {
      if (managed.process !== process) return;
      const status = exit.exitCode === 0 ? "exited" : "error";
      managed.summary = {
        ...managed.summary,
        status,
        updatedAt: new Date().toISOString(),
        exitCode: exit.exitCode,
        exitSignal: exit.signal,
        ...(status === "error" ? { errorMessage: `Process exited with code ${exit.exitCode}` } : {})
      };
      this.persist(managed.summary);
      this.broadcast(sessionId, { type: "sessionClosed", sessionId, exitCode: exit.exitCode, exitSignal: exit.signal });
      this.broadcast(sessionId, { type: "sessionUpdated", session: { ...managed.summary } });
      this.options.auditLog.write({
        type: "session.exited",
        actor: "system",
        sessionId,
        hostId: managed.summary.hostId,
        cwd: managed.summary.cwd,
        adapter: managed.summary.adapter,
        result: exit.exitCode === 0 ? "success" : "failure",
        metadata: { exitCode: exit.exitCode, signal: exit.signal }
      });
    });
  }

  private createProcess(input: TerminalProcessFactoryInput): TerminalProcess {
    if (this.options.processFactory) return this.options.processFactory(input);
    if (input.host.adapter === "mock") return new MockTerminalProcess(input.name, input.cwd);
    if (input.host.adapter === "ssh-tmux-codex") {
      return new SshTmuxCodexProcess({
        host: input.host,
        cwd: input.cwd,
        tmuxName: input.tmuxName,
        cols: input.size.cols,
        rows: input.size.rows,
        sshBatchMode: input.sshBatchMode,
        mode: input.mode
      });
    }
    throw new Error(`Unsupported terminal adapter: ${input.host.adapter}`);
  }

  private persist(summary: SessionSummary): void {
    this.options.sessionStore?.upsertSession(summary);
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
        status: managed.summary.adapter === "ssh-tmux-codex" ? "stale" : "exited",
        updatedAt: new Date().toISOString(),
        ...(managed.summary.adapter === "ssh-tmux-codex"
          ? { errorMessage: "Local SSH process was disposed after the idle timeout. Attach to reconnect to the known tmux session." }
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
