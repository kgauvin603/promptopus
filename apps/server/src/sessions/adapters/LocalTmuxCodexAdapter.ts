import { spawn as spawnProcess, spawnSync } from "node:child_process";
import type { ResumeStrategy, SessionTelemetrySummary } from "@promptopus/shared/protocol";
import type { HostConfig } from "../../config/hostRegistry.js";
import { localCommandEnv, resolveAgentCommand, resolveTmuxExecutable } from "../../config/localCommands.js";
import { normalizeLocalPath, parseAgentCommand, sanitizeTmuxName, shellQuote, type SupportedCli } from "../../utils/safeNames.js";
import type { CodexTuiLaunchConfig } from "../codexTuiConfig.js";
import { applyCodexTuiLaunchOverrides } from "../codexTuiConfig.js";
import { parseSafeResumeArg } from "../codexResume.js";
import type { StructuredProcessEvent, TerminalExit, TerminalProcess } from "../TerminalProcess.js";
import type { CodexResumeLaunch, SshTmuxStartMode } from "./SshTmuxCodexAdapter.js";
import { recoverDirectLocalTelemetry, recoverLocalAppServerTelemetry, startDirectLocalAppServerTelemetry, startLocalAppServerTelemetry, type LocalAppServerTelemetryOptions } from "../../telemetry/LocalAppServerTelemetry.js";

type SaveCloseCommand = "/quit" | "/exit";

interface NodePtyModule {
  spawn(file: string, args: string[], options: {
    name?: string;
    cols?: number;
    rows?: number;
    cwd?: string;
    env?: NodeJS.ProcessEnv;
  }): {
    write(data: string): void;
    resize(cols: number, rows: number): void;
    kill(signal?: string): void;
    onData(callback: (data: string) => void): void;
    onExit(callback: (event: { exitCode: number; signal?: number | string }) => void): void;
    pid: number;
  };
}

interface RuntimeTerminalProcess {
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(signal?: string): void;
  onData(callback: (data: string) => void): void;
  onExit(callback: (event: { exitCode: number; signal?: number | string }) => void): void;
}

export interface LocalTmuxCodexOptions {
  host: HostConfig;
  cwd: string;
  tmuxName: string;
  cols: number;
  rows: number;
  mode: SshTmuxStartMode;
  resume?: CodexResumeLaunch;
  localPathExtra?: string;
  codexTui?: CodexTuiLaunchConfig;
  telemetry?: { sessionId: string; previous?: SessionTelemetrySummary | undefined };
  claudeSessionId?: string;
}

export class LocalTmuxCodexProcess implements TerminalProcess {
  private readonly dataCallbacks = new Set<(data: string) => void>();
  private readonly exitCallbacks = new Set<(exit: TerminalExit) => void>();
  private readonly structuredEventCallbacks = new Set<(event: StructuredProcessEvent) => void>();
  private terminalProcess: RuntimeTerminalProcess | undefined;
  private bufferedWrites: string[] = [];
  private pendingResize: { cols: number; rows: number } | undefined;
  private lastSize: { cols: number; rows: number };
  private closed = false;
  private permanentlyKilled = false;

  constructor(private readonly options: LocalTmuxCodexOptions) {
    this.lastSize = { cols: options.cols, rows: options.rows };
    void this.start();
  }

  write(data: string): void {
    if (this.closed) return;
    if (!this.terminalProcess) {
      this.bufferedWrites.push(data);
      return;
    }
    this.terminalProcess.write(data);
  }

  resize(cols: number, rows: number): void {
    if (this.closed) return;
    if (!isSupportedTerminalSize(cols, rows)) return;
    if (this.lastSize.cols === cols && this.lastSize.rows === rows) return;
    this.lastSize = { cols, rows };
    if (!this.terminalProcess) {
      this.pendingResize = { cols, rows };
      return;
    }
    this.terminalProcess.resize(cols, rows);
  }

  dispose(): void {
    if (this.closed) return;
    this.closed = true;
    this.terminalProcess?.kill();
  }

  kill(): void {
    if (this.permanentlyKilled) return;
    this.permanentlyKilled = true;
    this.closed = true;
    this.runLocalTmuxCommand(buildLocalTmuxKillArgs(this.options.tmuxName), { emitErrors: true });
    this.terminalProcess?.kill();
  }

  async sendSaveCloseCommand(command: SaveCloseCommand): Promise<boolean> {
    if (this.closed) return false;
    return this.runLocalTmuxCommand(buildLocalTmuxSendKeysArgs(this.options.tmuxName, command));
  }

  async isSessionRunning(): Promise<boolean> {
    if (this.closed) return false;
    return this.runLocalTmuxCommand(buildLocalTmuxHasSessionArgs(this.options.tmuxName));
  }

  onData(callback: (data: string) => void): void {
    this.dataCallbacks.add(callback);
  }

  onExit(callback: (exit: TerminalExit) => void): void {
    this.exitCallbacks.add(callback);
  }

  onStructuredEvent(callback: (event: StructuredProcessEvent) => void): void {
    this.structuredEventCallbacks.add(callback);
  }

  private async start(): Promise<void> {
    try {
      const nodePty = (await import("node-pty")) as unknown as NodePtyModule;
      const tmuxExecutable = resolveTmuxExecutable(this.options.localPathExtra);
      if (!tmuxExecutable) throw new Error("tmux is required on this Mac for local project sessions. Install it with: brew install tmux");
      const cli = cliForHost(this.options.host);
      const resolvedCodex = resolveAgentCommand(this.options.host.codexCommand, cli, this.options.localPathExtra);
      const launchOptions: Parameters<typeof buildLocalTmuxCodexArgs>[0] = {
        cwd: this.options.cwd,
        tmuxName: this.options.tmuxName,
        codexCommand: this.options.host.codexCommand,
        mode: this.options.mode,
        localPathExtra: this.options.localPathExtra ?? ""
        ,cli
      };
      if (this.options.resume) launchOptions.resume = this.options.resume;
      if (this.options.claudeSessionId) launchOptions.claudeSessionId = this.options.claudeSessionId;
      if (cli === "codex" && this.options.codexTui) launchOptions.codexTui = this.options.codexTui;
      if (cli === "codex" && this.options.telemetry) {
        try {
          const resumeThreadId = this.options.resume?.strategy === "session-id" ? parseSafeResumeArg(this.options.resume.resumeArg)?.resumeArg : undefined;
          const initialThreadId = this.options.telemetry.previous?.threadId ?? resumeThreadId;
          const telemetryOptions: LocalAppServerTelemetryOptions = {
            sessionId: this.options.telemetry.sessionId,
            cwd: normalizeLocalPath(this.options.cwd),
            ...(resolvedCodex ? { codexExecutable: resolvedCodex.executable } : {}),
            ...(initialThreadId ? { initialThreadId } : {}),
            onEvent: (event) => this.emitStructuredEvent(event),
            onState: (state, reason) => this.emitStructuredEvent({ kind: "thread", method: "promptopus/telemetry/state", summary: "Telemetry state", details: { state, reason } })
          };
          const previous = this.options.telemetry.previous;
          const telemetry = this.options.mode === "attach-existing"
            ? previous?.endpoint && previous.proxyEndpoint && previous.threadId
              ? previous.endpoint === previous.proxyEndpoint
                ? await recoverDirectLocalTelemetry(telemetryOptions, previous.endpoint, previous.appServerPid)
                : await recoverLocalAppServerTelemetry(telemetryOptions, previous.endpoint, previous.proxyEndpoint, previous.appServerPid)
              : undefined
            : this.options.resume?.strategy === "last-in-cwd" ? await startLocalAppServerTelemetry(telemetryOptions) : await startDirectLocalAppServerTelemetry(telemetryOptions);
          if (telemetry && this.options.mode !== "attach-existing") launchOptions.remoteEndpoint = telemetry.endpoint;
          if (telemetry) {
            const version = resolvedCodex ? spawnSync(resolvedCodex.executable, ["--version"], { encoding: "utf8", timeout: 3000 }).stdout?.trim().split("\n")[0] : undefined;
            this.emitStructuredEvent({ kind: "thread", method: "promptopus/telemetry/endpoint", summary: "Telemetry endpoint", details: { endpoint: telemetry.appServerEndpoint, proxyEndpoint: telemetry.endpoint, codexVersion: version, appServerPid: telemetry.appServerPid } });
          }
        } catch {
          this.emitStructuredEvent({ kind: "thread", method: "promptopus/telemetry/state", summary: "Telemetry unavailable", details: { state: "disconnected", reason: "Local App Server setup failed; inspect doctor and trace diagnostics." } });
        }
      }
      const args = buildLocalTmuxCodexArgs(launchOptions);
      const launchSize = this.consumePendingResize() ?? { cols: this.options.cols, rows: this.options.rows };
      this.emit(`\x1b[90mlocal tmux: ${tmuxExecutable} ${args.join(" ")}\x1b[0m\r\n`);
      if (this.closed) return;
      this.terminalProcess = nodePty.spawn(tmuxExecutable, args, {
        name: "xterm-256color",
        cols: launchSize.cols,
        rows: launchSize.rows,
        cwd: normalizeLocalPath(this.options.cwd),
        env: localCommandEnv(this.options.localPathExtra)
      });
      this.terminalProcess.onData((data) => this.emit(data));
      this.terminalProcess.onExit((event) => {
        this.closed = true;
        const signal = event.signal == null ? null : String(event.signal);
        for (const callback of this.exitCallbacks) callback({ exitCode: event.exitCode, signal });
      });
      this.applyPendingResize();
      for (const data of this.bufferedWrites) this.terminalProcess.write(data);
      this.bufferedWrites = [];
    } catch (error) {
      this.emit(`\r\n\x1b[31mfailed to start local tmux Codex adapter: ${safeLocalStartupError(error)}\x1b[0m\r\n`);
      for (const callback of this.exitCallbacks) callback({ exitCode: 1, signal: null });
    }
  }

  private emit(data: string): void {
    for (const callback of this.dataCallbacks) callback(data);
  }

  private emitStructuredEvent(event: StructuredProcessEvent): void {
    for (const callback of this.structuredEventCallbacks) callback(event);
  }

  private consumePendingResize(): { cols: number; rows: number } | undefined {
    const pendingResize = this.pendingResize;
    this.pendingResize = undefined;
    return pendingResize;
  }

  private applyPendingResize(): void {
    const pendingResize = this.consumePendingResize();
    if (!pendingResize || !this.terminalProcess) return;
    this.terminalProcess.resize(pendingResize.cols, pendingResize.rows);
  }

  private runLocalTmuxCommand(args: string[], options: { emitErrors?: boolean } = {}): Promise<boolean> {
    return new Promise((resolve) => {
      const tmuxExecutable = resolveTmuxExecutable(this.options.localPathExtra);
      if (!tmuxExecutable) {
        if (options.emitErrors) this.emit("\r\n\x1b[31mlocal tmux control failed: tmux is required on this Mac for local project sessions. Install it with: brew install tmux\x1b[0m\r\n");
        resolve(false);
        return;
      }
      const child = spawnProcess(tmuxExecutable, args, {
        cwd: normalizeLocalPath(this.options.cwd),
        env: localCommandEnv(this.options.localPathExtra),
        stdio: ["ignore", options.emitErrors ? "pipe" : "ignore", options.emitErrors ? "pipe" : "ignore"]
      });
      if (options.emitErrors) {
        child.stdout?.setEncoding("utf8");
        child.stderr?.setEncoding("utf8");
        child.stdout?.on("data", (data: string) => this.emit(data));
        child.stderr?.on("data", (data: string) => this.emit(data));
      }
      const timeout = setTimeout(() => {
        child.kill();
        resolve(false);
      }, 10_000);
      timeout.unref();
      child.on("error", (error) => {
        clearTimeout(timeout);
        if (options.emitErrors) this.emit(`\r\n\x1b[31mlocal tmux control failed: ${safeLocalStartupError(error)}\x1b[0m\r\n`);
        resolve(false);
      });
      child.on("exit", (code) => {
        clearTimeout(timeout);
        resolve(code === 0);
      });
    });
  }
}

export function buildLocalTmuxCodexArgs(options: {
  cwd: string;
  tmuxName: string;
  codexCommand: string;
  mode: SshTmuxStartMode;
  resume?: CodexResumeLaunch;
  localPathExtra?: string;
  codexTui?: CodexTuiLaunchConfig;
  remoteEndpoint?: string;
  cli?: SupportedCli;
  claudeSessionId?: string;
}): string[] {
  const safeTmuxName = sanitizeTmuxName(options.tmuxName);
  if (options.mode === "attach-existing") return ["attach-session", "-t", safeTmuxName];
  return ["new-session", "-A", "-s", safeTmuxName, buildLocalCodexShellCommand(options.cwd, options.codexCommand, options.resume, options.localPathExtra, options.codexTui, options.remoteEndpoint, options.cli ?? "codex", options.claudeSessionId)];
}

export function buildLocalTmuxSendKeysArgs(tmuxName: string, command: SaveCloseCommand): string[] {
  if (command !== "/quit" && command !== "/exit") throw new Error("Unsupported Codex exit command");
  return ["send-keys", "-t", sanitizeTmuxName(tmuxName), "C-u", command, "Enter"];
}

export function buildLocalTmuxHasSessionArgs(tmuxName: string): string[] {
  return ["has-session", "-t", sanitizeTmuxName(tmuxName)];
}

export function buildLocalTmuxKillArgs(tmuxName: string): string[] {
  return ["kill-session", "-t", sanitizeTmuxName(tmuxName)];
}

export function buildLocalCodexShellCommand(cwd: string, codexCommand: string, resume?: CodexResumeLaunch, localPathExtra = "", codexTui?: CodexTuiLaunchConfig, remoteEndpoint?: string, cli: SupportedCli = "codex", claudeSessionId?: string): string {
  const normalizedCwd = normalizeLocalPath(cwd);
  const resolvedCodex = resolveAgentCommand(codexCommand, cli, localPathExtra);
  const codexArgv = resolvedCodex ? [resolvedCodex.executable, ...resolvedCodex.args] : parseAgentCommand(codexCommand, cli);
  if (cli === "codex") {
    codexArgv.splice(0, codexArgv.length, ...applyCodexTuiLaunchOverrides(codexArgv, codexTui));
    if (remoteEndpoint !== undefined) codexArgv.push("--remote", remoteEndpoint);
  }
  if (cli === "codex" && resume?.strategy === "session-id") {
    const parsed = parseSafeResumeArg(resume.resumeArg);
    if (!parsed) throw new Error("Unsafe Codex resume arg");
    codexArgv.push("resume", parsed.resumeArg);
  } else if (cli === "codex" && resume?.strategy === "last-in-cwd") {
    codexArgv.push("resume", "--last");
  }
  if (cli === "claude") {
    if (resume?.strategy === "session-id") codexArgv.push("--resume", assertClaudeSessionId(resume.resumeArg));
    else if (claudeSessionId) codexArgv.push("--session-id", assertClaudeSessionId(claudeSessionId));
  }
  return `cd ${shellQuote(normalizedCwd)} && exec ${codexArgv.map((part) => shellQuote(part)).join(" ")}`;
}

function assertClaudeSessionId(value: string): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) throw new Error("Unsafe Claude session id");
  return value.toLowerCase();
}

function cliForHost(host: HostConfig): SupportedCli {
  return host.adapter === "local-tmux-claude" ? "claude" : "codex";
}

function safeLocalStartupError(error: unknown): string {
  const candidate = error as Partial<NodeJS.ErrnoException>;
  if (candidate.code === "ENOENT") return "tmux is required on this Mac for local project sessions. Install it with: brew install tmux";
  if (candidate.code === "EACCES") return "local tmux executable could not be launched due to permissions";
  const message = error instanceof Error ? error.message : String(error);
  if (/Cannot find (?:module|package) ['"]node-pty['"]/i.test(message)) {
    return "production local sessions require node-pty; run npm rebuild node-pty";
  }
  return message;
}

function isSupportedTerminalSize(cols: number, rows: number): boolean {
  return (
    Number.isInteger(cols) &&
    Number.isInteger(rows) &&
    cols >= 20 &&
    cols <= 500 &&
    rows >= 5 &&
    rows <= 200
  );
}
