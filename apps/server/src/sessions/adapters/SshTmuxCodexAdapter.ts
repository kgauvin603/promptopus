import { spawn as spawnProcess, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createConnection } from "node:net";
import type { ResumeStrategy, SessionTelemetrySummary } from "@promptopus/shared/protocol";
import type { HostConfig } from "../../config/hostRegistry.js";
import type { CodexTuiLaunchConfig } from "../codexTuiConfig.js";
import { applyCodexTuiLaunchOverrides } from "../codexTuiConfig.js";
import {
  assertSafeHostAddress,
  assertSafeSshAlias,
  assertSafeUnixUser,
  normalizeRemotePath,
  parseAgentCommand,
  sanitizeTmuxName,
  shellQuote,
  type SupportedCli
} from "../../utils/safeNames.js";
import { parseSafeResumeArg } from "../codexResume.js";
import type { StructuredProcessEvent, TerminalExit, TerminalProcess } from "../TerminalProcess.js";
import { allocateLoopbackPort, startDirectForwardedTelemetry, startForwardedAppServerTelemetry, stopLocalAppServerTelemetry, type LocalAppServerTelemetryOptions } from "../../telemetry/LocalAppServerTelemetry.js";

export type CodexResumeLaunch =
  | { strategy: Extract<ResumeStrategy, "session-id">; resumeArg: string }
  | { strategy: Extract<ResumeStrategy, "last-in-cwd"> };

type CodexResumeLaunchInput = string | CodexResumeLaunch | undefined;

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

interface SshProcessLaunch {
  process: RuntimeTerminalProcess;
}

export interface SshTmuxOptions {
  host: HostConfig;
  cwd: string;
  tmuxName: string;
  cols: number;
  rows: number;
  sshBatchMode: boolean;
  mode: SshTmuxStartMode;
  resume?: CodexResumeLaunchInput;
  resumeArg?: string;
  codexTui?: CodexTuiLaunchConfig;
  telemetry?: { sessionId: string; previous?: SessionTelemetrySummary | undefined };
  claudeSessionId?: string;
}

interface SshTmuxArgsOptions {
  host: HostConfig;
  cwd: string;
  tmuxName: string;
  sshBatchMode: boolean;
  mode: SshTmuxStartMode;
  resume?: CodexResumeLaunchInput;
  resumeArg?: string;
  codexTui?: CodexTuiLaunchConfig;
  remoteTelemetry?: { remotePort?: number; localProxyPort?: number; localForwardPort: number; remoteAppServerPort: number; direct?: boolean };
  claudeSessionId?: string;
}

export type SshTmuxStartMode = "create-or-attach" | "attach-existing";

export class SshTmuxCodexProcess implements TerminalProcess {
  private readonly dataCallbacks = new Set<(data: string) => void>();
  private readonly exitCallbacks = new Set<(exit: TerminalExit) => void>();
  private readonly structuredEventCallbacks = new Set<(event: StructuredProcessEvent) => void>();
  private terminalProcess: RuntimeTerminalProcess | undefined;
  private bufferedWrites: string[] = [];
  private pendingResize: { cols: number; rows: number } | undefined;
  private lastSize: { cols: number; rows: number };
  private closed = false;
  private permanentlyKilled = false;
  private tunnelProcess: ChildProcess | undefined;
  private tunnelRetry: NodeJS.Timeout | undefined;

  constructor(private readonly options: SshTmuxOptions) {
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
    if (sameTerminalSize(this.lastSize, { cols, rows })) return;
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
    if (this.tunnelRetry) clearTimeout(this.tunnelRetry);
    this.terminalProcess?.kill();
    this.tunnelProcess?.kill();
  }

  kill(): void {
    if (this.permanentlyKilled) return;
    this.permanentlyKilled = true;
    this.closed = true;
    if (this.tunnelRetry) clearTimeout(this.tunnelRetry);
    this.killRemoteTmuxSession();
    this.terminalProcess?.kill();
    this.tunnelProcess?.kill();
  }

  async sendSaveCloseCommand(command: SaveCloseCommand): Promise<boolean> {
    if (this.closed) return false;
    return this.runControlSshCommand(buildSshTmuxSendKeysArgs({
      host: this.options.host,
      tmuxName: this.options.tmuxName,
      sshBatchMode: this.options.sshBatchMode,
      command
    }));
  }

  async isSessionRunning(): Promise<boolean> {
    if (this.closed) return false;
    return this.runControlSshCommand(buildSshTmuxHasSessionArgs({
      host: this.options.host,
      tmuxName: this.options.tmuxName,
      sshBatchMode: this.options.sshBatchMode
    }));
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
      const { host, cwd, tmuxName, cols, rows, sshBatchMode, mode, resume, resumeArg } = this.options;
      const sshExecutable = resolveSshExecutable();
      let remoteTelemetry: SshTmuxArgsOptions["remoteTelemetry"];
      let remoteCodexVersion: string | undefined;
      let remoteServerStarted = false;
      if (this.options.telemetry && (mode !== "attach-existing" || this.options.telemetry.previous?.threadId)) {
        try {
          if (mode !== "attach-existing") remoteCodexVersion = await verifyRemoteCodexTelemetry(host, sshBatchMode);
          const localForwardPort = await allocateLoopbackPort();
          const previous = this.options.telemetry.previous;
          const resumeLaunch = normalizeResumeLaunch(resume ?? resumeArg);
          const resumeThreadId = resumeLaunch?.strategy === "session-id" ? parseSafeResumeArg(resumeLaunch.resumeArg)?.resumeArg : undefined;
          const direct = mode === "attach-existing" ? previous?.endpoint === previous?.proxyEndpoint : resumeLaunch?.strategy !== "last-in-cwd";
          const remoteAppPort = remoteAppServerPort(this.options.telemetry.sessionId);
          if (direct) {
            if (mode !== "attach-existing") { await startRemoteAppServer(host, tmuxName, sshBatchMode, remoteAppPort); remoteServerStarted = true; }
            await this.connectCollectorTunnel(localForwardPort, remoteAppPort);
          }
          const initialThreadId = previous?.threadId ?? resumeThreadId;
          const telemetryOptions: LocalAppServerTelemetryOptions = {
            sessionId: this.options.telemetry.sessionId,
            cwd,
            ...(initialThreadId ? { initialThreadId } : {}),
            onEvent: (event) => this.emitStructuredEvent(event),
            onState: (state, reason) => this.emitStructuredEvent({
              kind: "thread",
              method: "promptopus/telemetry/state",
              summary: "Telemetry state",
              details: { state, reason, transport: "ssh" }
            })
          };
          const telemetry = direct
            ? await startDirectForwardedTelemetry(telemetryOptions, localForwardPort, `ws://127.0.0.1:${remoteAppPort}`)
            : await startForwardedAppServerTelemetry(telemetryOptions, localForwardPort);
          remoteTelemetry = direct
            ? { localForwardPort, remoteAppServerPort: remoteAppPort, direct: true }
            : { remotePort: remoteTelemetryPort(this.options.telemetry.sessionId), localProxyPort: loopbackPort(telemetry.endpoint), localForwardPort, remoteAppServerPort: remoteAppPort };
          this.emitStructuredEvent({ kind: "thread", method: "promptopus/telemetry/endpoint", summary: "Telemetry endpoint", details: { endpoint: `ws://127.0.0.1:${remoteAppPort}`, proxyEndpoint: direct ? `ws://127.0.0.1:${remoteAppPort}` : telemetry.endpoint, transport: "ssh", codexVersion: remoteCodexVersion ?? previous?.codexVersion } });
        } catch {
          this.tunnelProcess?.kill();
          this.tunnelProcess = undefined;
          if (this.options.telemetry) stopLocalAppServerTelemetry(this.options.telemetry.sessionId);
          if (remoteServerStarted) void stopRemoteAppServer(host, tmuxName, sshBatchMode);
          this.emitStructuredEvent({ kind: "thread", method: "promptopus/telemetry/state", summary: "Telemetry unavailable", details: { state: "disconnected", transport: "ssh", reason: "Remote Codex capability check, App Server, or forwarding setup failed." } });
        }
      }
      const args = buildSshTmuxCodexArgs({
        host,
        cwd,
        tmuxName,
        sshBatchMode,
        mode,
        ...(remoteTelemetry === undefined ? {} : { remoteTelemetry }),
        ...(this.options.codexTui === undefined ? {} : { codexTui: this.options.codexTui }),
        ...(resume === undefined && resumeArg === undefined ? {} : { resume: resume ?? resumeArg })
      });
      const remoteCommand = args[args.length - 1] ?? "";

      if (this.closed) return;
      this.emit(`\x1b[90mconnecting: ${sshExecutable} ${sshDisplayTarget(host)} ${remoteCommand}\x1b[0m\r\n`);
      const launchSize = this.consumePendingResize() ?? { cols, rows };
      const launch = await this.launchSshProcess(sshExecutable, args, launchSize.cols, launchSize.rows);
      this.terminalProcess = launch.process;
      if (remoteTelemetry && !remoteTelemetry.direct) this.emitStructuredEvent({ kind: "thread", method: "promptopus/telemetry/tunnel", summary: "SSH tunnel connected", details: { state: "connected" } });
      if (this.closed) {
        this.terminalProcess.kill();
        return;
      }
      this.terminalProcess.onData((data) => this.emit(data));
      this.terminalProcess.onExit((event) => {
        if (remoteTelemetry && !remoteTelemetry.direct) this.emitStructuredEvent({ kind: "thread", method: "promptopus/telemetry/tunnel", summary: "SSH tunnel disconnected", details: { state: "disconnected" } });
        this.closed = true;
        const signal = event.signal == null ? null : String(event.signal);
        for (const callback of this.exitCallbacks) callback({ exitCode: event.exitCode, signal });
      });
      this.applyPendingResize();
      for (const data of this.bufferedWrites) this.terminalProcess.write(data);
      this.bufferedWrites = [];
    } catch (error) {
      const message = safeSshStartupError(error);
      this.emit(`\r\n\x1b[31mfailed to start SSH tmux Codex adapter: ${message}\x1b[0m\r\n`);
      for (const callback of this.exitCallbacks) callback({ exitCode: 1, signal: null });
    }
  }

  private emit(data: string): void {
    for (const callback of this.dataCallbacks) callback(data);
  }

  private emitStructuredEvent(event: StructuredProcessEvent): void {
    for (const callback of this.structuredEventCallbacks) callback(event);
  }

  private async connectCollectorTunnel(localPort: number, remotePort: number): Promise<void> {
    if (this.closed) return;
    const child = await startCollectorTunnel(this.options.host, this.options.sshBatchMode, localPort, remotePort);
    if (this.closed) { child.kill(); return; }
    this.tunnelProcess = child;
    this.emitStructuredEvent({ kind: "thread", method: "promptopus/telemetry/tunnel", summary: "SSH tunnel connected", details: { state: "connected" } });
    child.once("exit", () => {
      if (this.tunnelProcess !== child) return;
      this.tunnelProcess = undefined;
      if (this.closed) return;
      this.emitStructuredEvent({ kind: "thread", method: "promptopus/telemetry/tunnel", summary: "SSH tunnel reconnecting", details: { state: "reconnecting" } });
      const retry = async () => {
        if (this.closed || this.tunnelProcess) return;
        try { await this.connectCollectorTunnel(localPort, remotePort); }
        catch {
          if (!this.closed) {
            this.tunnelRetry = setTimeout(() => { void retry(); }, 2000);
            this.tunnelRetry.unref();
          }
        }
      };
      this.tunnelRetry = setTimeout(() => { void retry(); }, 500);
      this.tunnelRetry.unref();
    });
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

  private async launchSshProcess(file: string, args: string[], cols: number, rows: number): Promise<SshProcessLaunch> {
    const options = {
      cwd: process.cwd(),
      env: sshProcessEnv()
    };

    try {
      const nodePty = (await import("node-pty")) as unknown as NodePtyModule;
      return {
        process: nodePty.spawn(file, args, {
          name: "xterm-256color",
          cols,
          rows,
          ...options
        })
      };
    } catch (error) {
      if (!shouldFallbackToPipedSsh(error)) throw error;
      if (!isPipedSshFallbackEnabled()) {
        throw new Error(
          `${safeSshStartupError(error)}; production SSH sessions require node-pty. ` +
          "Run npm rebuild node-pty, or set CODEX_MUX_ALLOW_PIPED_SSH_FALLBACK=true to use degraded piped SSH without resize support."
        );
      }
      this.emit(
        `\x1b[33mlocal pseudo-terminal unavailable: ${safeSshStartupError(error)}; ` +
        "falling back to degraded piped SSH; terminal resize is unsupported\x1b[0m\r\n"
      );
      return {
        process: new PipedSshTerminalProcess(file, args, options)
      };
    }
  }

  private killRemoteTmuxSession(): void {
    const { host, tmuxName, sshBatchMode } = this.options;
    const sshExecutable = resolveSshExecutable();
    const args = buildSshTmuxKillSessionArgs({ host, tmuxName, sshBatchMode, ...(this.options.telemetry ? { killAppServer: true } : {}) });
    const child = spawnProcess(sshExecutable, args, {
      cwd: process.cwd(),
      env: {
        ...process.env,
        TERM: "xterm-256color"
      },
      stdio: ["ignore", "pipe", "pipe"]
    });

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (data: string) => this.emit(data));
    child.stderr?.on("data", (data: string) => this.emit(data));
    child.on("error", (error) => {
      this.emit(`\r\n\x1b[31mfailed to request remote tmux kill: ${error.message}\x1b[0m\r\n`);
    });
    child.on("exit", (code, signal) => {
      if (code === 0) return;
      const detail = signal ? `signal ${signal}` : `exit code ${code ?? "unknown"}`;
      this.emit(`\r\n\x1b[31mremote tmux kill did not complete cleanly: ${detail}\x1b[0m\r\n`);
    });
  }

  private runControlSshCommand(args: string[]): Promise<boolean> {
    return new Promise((resolve) => {
      const child = spawnProcess(resolveSshExecutable(), args, {
        cwd: process.cwd(),
        env: sshProcessEnv(),
        stdio: ["ignore", "ignore", "ignore"]
      });
      const timeout = setTimeout(() => {
        child.kill();
        resolve(false);
      }, 10_000);
      timeout.unref();
      child.on("error", () => {
        clearTimeout(timeout);
        resolve(false);
      });
      child.on("exit", (code) => {
        clearTimeout(timeout);
        resolve(code === 0);
      });
    });
  }
}

export async function verifyRemoteCodexTelemetry(host: HostConfig, sshBatchMode: boolean): Promise<string> {
  const codex = parseAgentCommand(host.codexCommand, "codex")[0];
  if (!codex) throw new Error("Remote Codex executable is missing.");
  const command = `${shellQuote(codex)} --version && ${shellQuote(codex)} --help && ${shellQuote(codex)} app-server --help`;
  const args = [...buildSshBaseArgs({ allocateTty: false, sshBatchMode }), ...buildSshTargetArgs(host), command];
  return new Promise<string>((resolve, reject) => {
    const child = spawnProcess(resolveSshExecutable(), args, { stdio: ["ignore", "pipe", "pipe"], env: sshProcessEnv() });
    let output = "";
    child.stdout?.on("data", (chunk: Buffer) => { output = (output + chunk.toString()).slice(-32_000); });
    child.stderr?.on("data", (chunk: Buffer) => { output = (output + chunk.toString()).slice(-32_000); });
    const timeout = setTimeout(() => child.kill(), 15_000);
    child.once("error", () => { clearTimeout(timeout); reject(new Error("Remote Codex capability check could not start.")); });
    child.once("exit", (code) => {
      clearTimeout(timeout);
      if (code === 0 && /--remote\s/.test(output) && /--listen\s/.test(output)) resolve(output.match(/codex-cli\s+[0-9][^\s]*/)?.[0] ?? "Codex version unavailable");
      else reject(new Error("Remote Codex does not advertise App Server and remote TUI support, or SSH is unavailable."));
    });
  });
}

export async function verifyRemoteForwarding(host: HostConfig, sshBatchMode: boolean): Promise<void> {
  const localPort = await allocateLoopbackPort();
  const args = [
    ...buildSshBaseArgs({ allocateTty: false, sshBatchMode }),
    "-o", "ExitOnForwardFailure=yes",
    "-L", `127.0.0.1:${localPort}:127.0.0.1:9`,
    "-R", "127.0.0.1:0:127.0.0.1:9",
    ...buildSshTargetArgs(host), "true"
  ];
  await new Promise<void>((resolve, reject) => {
    const child = spawnProcess(resolveSshExecutable(), args, { stdio: ["ignore", "ignore", "ignore"], env: sshProcessEnv() });
    const timeout = setTimeout(() => child.kill(), 15_000);
    child.once("error", () => { clearTimeout(timeout); reject(new Error("SSH forwarding check could not start.")); });
    child.once("exit", (code) => { clearTimeout(timeout); if (code === 0) resolve(); else reject(new Error("SSH local or remote loopback forwarding unavailable.")); });
  });
}

async function startRemoteAppServer(host: HostConfig, tmuxName: string, sshBatchMode: boolean, port: number): Promise<void> {
  const command = buildRemoteAppServerStartCommand(host.codexCommand, tmuxName, port);
  const args = [...buildSshBaseArgs({ allocateTty: false, sshBatchMode }), ...buildSshTargetArgs(host), command];
  await new Promise<void>((resolve, reject) => {
    const child = spawnProcess(resolveSshExecutable(), args, { stdio: ["ignore", "ignore", "ignore"], env: sshProcessEnv() });
    const timeout = setTimeout(() => child.kill(), 15_000);
    child.once("error", () => { clearTimeout(timeout); reject(new Error("Could not launch remote App Server.")); });
    child.once("exit", (code) => { clearTimeout(timeout); if (code === 0) resolve(); else reject(new Error("Remote App Server tmux launch failed.")); });
  });
}

export function buildRemoteAppServerStartCommand(codexCommand: string, tmuxName: string, port: number): string {
  assertTelemetryPort(port);
  const serverName = sanitizeTmuxName(`${tmuxName}-appserver`);
  const codex = parseAgentCommand(codexCommand, "codex")[0];
  if (!codex) throw new Error("Remote Codex executable is missing.");
  return `tmux has-session -t ${shellQuote(serverName)} 2>/dev/null || tmux new-session -d -s ${shellQuote(serverName)} ${shellQuote(`${shellQuote(codex)} app-server --listen ${shellQuote(`ws://127.0.0.1:${port}`)}`)}`;
}

async function stopRemoteAppServer(host: HostConfig, tmuxName: string, sshBatchMode: boolean): Promise<void> {
  const serverName = sanitizeTmuxName(`${tmuxName}-appserver`);
  const args = [...buildSshBaseArgs({ allocateTty: false, sshBatchMode }), ...buildSshTargetArgs(host), `tmux kill-session -t ${shellQuote(serverName)}`];
  await new Promise<void>((resolve) => {
    const child = spawnProcess(resolveSshExecutable(), args, { stdio: ["ignore", "ignore", "ignore"], env: sshProcessEnv() });
    const timeout = setTimeout(() => { child.kill(); resolve(); }, 10_000);
    child.once("error", () => { clearTimeout(timeout); resolve(); });
    child.once("exit", () => { clearTimeout(timeout); resolve(); });
  });
}

async function startCollectorTunnel(host: HostConfig, sshBatchMode: boolean, localPort: number, remotePort: number): Promise<ChildProcess> {
  const args = [...buildSshBaseArgs({ allocateTty: false, sshBatchMode }), "-o", "ExitOnForwardFailure=yes", "-N", "-L", `127.0.0.1:${localPort}:127.0.0.1:${remotePort}`, ...buildSshTargetArgs(host)];
  const child = spawnProcess(resolveSshExecutable(), args, { stdio: ["ignore", "ignore", "ignore"], env: sshProcessEnv() });
  let failed = false;
  child.once("error", () => { failed = true; });
  child.once("exit", () => { failed = true; });
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline && !failed) {
    const ready = await new Promise<boolean>((resolve) => {
      const socket = createConnection({ host: "127.0.0.1", port: localPort });
      socket.once("connect", () => { socket.end(); resolve(true); });
      socket.once("error", () => resolve(false));
    });
    if (ready) return child;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  child.kill();
  throw new Error("SSH collector tunnel did not become ready.");
}

class PipedSshTerminalProcess implements RuntimeTerminalProcess {
  private readonly child: ChildProcess;
  private readonly dataCallbacks = new Set<(data: string) => void>();
  private readonly exitCallbacks = new Set<(event: { exitCode: number; signal?: number | string }) => void>();
  private pendingOutput: string[] = [];
  private pendingExit: { exitCode: number; signal?: number | string } | undefined;
  private exited = false;

  constructor(file: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) {
    this.child = spawnProcess(file, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"]
    });

    this.child.stdout?.setEncoding("utf8");
    this.child.stderr?.setEncoding("utf8");
    this.child.stdout?.on("data", (data: string) => this.emit(data));
    this.child.stderr?.on("data", (data: string) => this.emit(data));
    this.child.on("error", (error) => {
      this.emit(`\r\n\x1b[31mfailed to start SSH tmux Codex adapter: ${safeSshStartupError(error)}\x1b[0m\r\n`);
      this.notifyExit({ exitCode: 1 });
    });
    this.child.on("exit", (code, signal) => {
      this.notifyExit({
        exitCode: code ?? 1,
        ...(signal === null ? {} : { signal })
      });
    });
  }

  write(data: string): void {
    if (!this.child.stdin || this.child.stdin.destroyed) return;
    this.child.stdin.write(data);
  }

  resize(_cols: number, _rows: number): void {
    // No local PTY is available in fallback mode, so there is no safe resize
    // channel. Never write tmux commands into the live Codex stdin stream.
  }

  kill(signal?: string): void {
    if (signal === undefined) {
      this.child.kill();
      return;
    }
    this.child.kill(signal as NodeJS.Signals);
  }

  onData(callback: (data: string) => void): void {
    this.dataCallbacks.add(callback);
    for (const data of this.pendingOutput) callback(data);
    this.pendingOutput = [];
  }

  onExit(callback: (event: { exitCode: number; signal?: number | string }) => void): void {
    if (this.pendingExit) {
      callback(this.pendingExit);
      return;
    }
    this.exitCallbacks.add(callback);
  }

  private emit(data: string): void {
    if (this.dataCallbacks.size === 0) {
      this.pendingOutput.push(data);
      return;
    }
    for (const callback of this.dataCallbacks) callback(data);
  }

  private notifyExit(event: { exitCode: number; signal?: number | string }): void {
    if (this.exited) return;
    this.exited = true;
    if (this.exitCallbacks.size === 0) {
      this.pendingExit = event;
      return;
    }
    for (const callback of this.exitCallbacks) callback(event);
  }
}

export function buildSshTmuxCodexArgs(options: SshTmuxArgsOptions): string[] {
  const remoteCommand = options.mode === "attach-existing"
    ? buildRemoteTmuxAttachCommand(options.tmuxName)
    : buildRemoteTmuxCodexCommand(options.cwd, options.tmuxName, options.host.codexCommand, options.resume ?? options.resumeArg, options.host.adapter === "ssh-tmux-codex" ? options.codexTui : undefined, options.remoteTelemetry?.remotePort, options.remoteTelemetry?.remoteAppServerPort, options.host.adapter === "ssh-tmux-claude" ? "claude" : "codex", options.claudeSessionId);
  const args = buildSshBaseArgs({ allocateTty: true, sshBatchMode: options.sshBatchMode });
  if (options.remoteTelemetry && !options.remoteTelemetry.direct) {
    const { remotePort, localProxyPort, localForwardPort, remoteAppServerPort } = options.remoteTelemetry;
    assertTelemetryPort(remotePort as number);
    assertTelemetryPort(localProxyPort as number);
    assertTelemetryPort(localForwardPort);
    assertTelemetryPort(remoteAppServerPort);
    // The remote listener is loopback-only. It forwards to Promptopus's local
    // loopback proxy; neither the tunnel nor the App Server is public.
    args.push("-o", "ExitOnForwardFailure=yes", "-R", `127.0.0.1:${remotePort}:127.0.0.1:${localProxyPort}`);
    args.push("-L", `127.0.0.1:${localForwardPort}:127.0.0.1:${remoteAppServerPort}`);
  }
  args.push(...buildSshTargetArgs(options.host), remoteCommand);
  return args;
}

export function buildSshTmuxKillSessionArgs(options: Pick<SshTmuxArgsOptions, "host" | "tmuxName" | "sshBatchMode"> & { killAppServer?: boolean }): string[] {
  const args = buildSshBaseArgs({ allocateTty: false, sshBatchMode: options.sshBatchMode });
  const command = options.killAppServer
    ? `tmux kill-session -t ${shellQuote(sanitizeTmuxName(options.tmuxName))}; tmux kill-session -t ${shellQuote(sanitizeTmuxName(`${options.tmuxName}-appserver`))}`
    : buildRemoteTmuxKillCommand(options.tmuxName);
  args.push(...buildSshTargetArgs(options.host), command);
  return args;
}

export function buildSshTmuxSendKeysArgs(options: Pick<SshTmuxArgsOptions, "host" | "tmuxName" | "sshBatchMode"> & { command: SaveCloseCommand }): string[] {
  const args = buildSshBaseArgs({ allocateTty: false, sshBatchMode: options.sshBatchMode });
  args.push(...buildSshTargetArgs(options.host), buildRemoteTmuxSendKeysCommand(options.tmuxName, options.command));
  return args;
}

export function buildSshTmuxHasSessionArgs(options: Pick<SshTmuxArgsOptions, "host" | "tmuxName" | "sshBatchMode">): string[] {
  const args = buildSshBaseArgs({ allocateTty: false, sshBatchMode: options.sshBatchMode });
  args.push(...buildSshTargetArgs(options.host), buildRemoteTmuxHasSessionCommand(options.tmuxName));
  return args;
}

export function buildSshBaseArgs(options: { allocateTty: boolean; sshBatchMode: boolean }): string[] {
  const args = [
    options.allocateTty ? "-tt" : "-T",
    "-o",
    "StrictHostKeyChecking=yes",
    "-o",
    "ConnectTimeout=10",
    "-o",
    "ServerAliveInterval=30",
    "-o",
    "ServerAliveCountMax=3"
  ];
  if (options.sshBatchMode) args.push("-o", "BatchMode=yes");
  return args;
}

export function buildSshTargetArgs(host: HostConfig): string[] {
  if (host.ssh) {
    assertSafeHostAddress(host.ssh.host);
    assertSafeUnixUser(host.ssh.user);
    if (!host.ssh.resolvedIdentityKeyPath) throw new Error(`Structured SSH host ${host.id} is missing resolved identity key path`);
    const args = [
      "-i",
      host.ssh.resolvedIdentityKeyPath,
      "-o",
      "IdentitiesOnly=yes",
      "-p",
      String(host.ssh.port)
    ];
    args.push(`${host.ssh.user}@${host.ssh.host}`);
    return args;
  }

  if (!host.sshAlias) throw new Error(`Host ${host.id} is missing sshAlias`);
  assertSafeSshAlias(host.sshAlias);
  return [host.sshAlias];
}

export function sshDisplayTarget(host: HostConfig): string {
  if (host.ssh) return `${host.ssh.user}@${host.ssh.host} -p ${host.ssh.port}`;
  return host.sshAlias ?? host.id;
}

export function resolveSshExecutable(): string {
  return fs.existsSync("/usr/bin/ssh") ? "/usr/bin/ssh" : "ssh";
}

function sshProcessEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    TERM: "xterm-256color"
  };
}

function shouldFallbackToPipedSsh(error: unknown): boolean {
  const candidate = error as Partial<NodeJS.ErrnoException>;
  const message = error instanceof Error ? error.message : String(error);
  return (
    candidate.code === "ERR_MODULE_NOT_FOUND" ||
    /Cannot find (?:module|package) ['"]node-pty['"]/i.test(message) ||
    /posix_spawnp/i.test(message) ||
    /pty\.fork/i.test(message)
  );
}

function safeSshStartupError(error: unknown): string {
  const candidate = error as Partial<NodeJS.ErrnoException>;
  const message = error instanceof Error ? error.message : String(error);
  if (candidate.code === "ENOENT") {
    return "local ssh executable was not found; install OpenSSH or ensure ssh is on PATH";
  }
  if (candidate.code === "EACCES") {
    return "local ssh executable could not be launched due to permissions";
  }
  if (/posix_spawnp/i.test(message)) {
    return "node-pty could not create a local pseudo-terminal for ssh";
  }
  return message;
}

export function buildRemoteTmuxAttachCommand(tmuxName: string): string {
  // Restored sessions should reattach to the exact known tmux target. If it is
  // missing on the remote host, tmux should fail visibly instead of launching a
  // new Codex process with stale assumptions.
  const safeTmuxName = sanitizeTmuxName(tmuxName);
  return `exec tmux attach-session -t ${shellQuote(safeTmuxName)}`;
}

export function buildRemoteTmuxKillCommand(tmuxName: string): string {
  const safeTmuxName = sanitizeTmuxName(tmuxName);
  return `exec tmux kill-session -t ${shellQuote(safeTmuxName)}`;
}

export function buildRemoteTmuxSendKeysCommand(tmuxName: string, command: SaveCloseCommand): string {
  if (command !== "/quit" && command !== "/exit") throw new Error("Unsupported Codex exit command");
  const safeTmuxName = sanitizeTmuxName(tmuxName);
  return `exec tmux send-keys -t ${shellQuote(safeTmuxName)} C-u ${shellQuote(command)} Enter`;
}

export function buildRemoteTmuxHasSessionCommand(tmuxName: string): string {
  const safeTmuxName = sanitizeTmuxName(tmuxName);
  return `exec tmux has-session -t ${shellQuote(safeTmuxName)}`;
}

export function buildRemoteTmuxCodexCommand(cwd: string, tmuxName: string, codexCommand: string, resume?: CodexResumeLaunchInput, codexTui?: CodexTuiLaunchConfig, remoteTelemetryPort?: number, remoteAppServerPort?: number, cli: SupportedCli = "codex", claudeSessionId?: string): string {
  // Remote command is interpreted by the remote user's login shell. Keep all variable
  // parts quoted and never accept this command shape directly from the browser.
  const normalizedCwd = normalizeRemotePath(cwd);
  const safeTmuxName = sanitizeTmuxName(tmuxName);
  const codexArgv = cli === "codex"
    ? applyCodexTuiLaunchOverrides(parseAgentCommand(codexCommand, cli), codexTui)
    : parseAgentCommand(codexCommand, cli);
  if (remoteTelemetryPort !== undefined) assertTelemetryPort(remoteTelemetryPort);
  if (remoteAppServerPort !== undefined) assertTelemetryPort(remoteAppServerPort);
  if (cli === "codex" && (remoteTelemetryPort !== undefined || remoteAppServerPort !== undefined)) codexArgv.push("--remote", `ws://127.0.0.1:${remoteTelemetryPort ?? remoteAppServerPort}`);
  const resumeLaunch = normalizeResumeLaunch(resume);
  if (cli === "codex" && resumeLaunch?.strategy === "session-id") {
    const parsed = parseSafeResumeArg(resumeLaunch.resumeArg);
    if (!parsed) throw new Error("Unsafe Codex resume arg");
    codexArgv.push("resume", parsed.resumeArg);
  } else if (cli === "codex" && resumeLaunch?.strategy === "last-in-cwd") {
    codexArgv.push("resume", "--last");
  }
  if (cli === "claude") {
    if (resumeLaunch?.strategy === "session-id") codexArgv.push("--resume", assertClaudeSessionId(resumeLaunch.resumeArg));
    else if (claudeSessionId) codexArgv.push("--session-id", assertClaudeSessionId(claudeSessionId));
  }
  const quotedCodexArgv = codexArgv.map((part) => shellQuote(part)).join(" ");
  const inner = `cd ${shellQuote(normalizedCwd)} && exec ${quotedCodexArgv}`;
  if (remoteTelemetryPort !== undefined && remoteAppServerPort !== undefined) {
    assertTelemetryPort(remoteAppServerPort);
    const serverName = sanitizeTmuxName(`${safeTmuxName}-appserver`);
    const appServerCommand = `${shellQuote(codexArgv[0] ?? "codex")} app-server --listen ${shellQuote(`ws://127.0.0.1:${remoteAppServerPort}`)}`;
    return `tmux has-session -t ${shellQuote(serverName)} 2>/dev/null || tmux new-session -d -s ${shellQuote(serverName)} ${shellQuote(appServerCommand)}; tmux new-session -A -s ${shellQuote(safeTmuxName)} ${shellQuote(inner)}`;
  }
  return `tmux new-session -A -s ${shellQuote(safeTmuxName)} ${shellQuote(inner)}`;
}

function assertClaudeSessionId(value: string): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) throw new Error("Unsafe Claude session id");
  return value.toLowerCase();
}

/** A session-stable high port keeps the reverse tunnel isolated per tmux session. */
export function remoteTelemetryPort(sessionId: string): number {
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(sessionId)) throw new Error("Unsafe telemetry session id");
  const offset = createHash("sha256").update(sessionId).digest().readUInt16BE(0) % 10_000;
  return 42_000 + offset;
}

export function remoteAppServerPort(sessionId: string): number {
  return remoteTelemetryPort(sessionId) + 10_000;
}

function loopbackPort(endpoint: string): number {
  const url = new URL(endpoint);
  if (url.hostname !== "127.0.0.1" || url.protocol !== "ws:") throw new Error("Telemetry endpoint must be a loopback WebSocket URL");
  const port = Number(url.port);
  assertTelemetryPort(port);
  return port;
}

function assertTelemetryPort(port: number): void {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("Unsafe telemetry port");
}

function normalizeResumeLaunch(resume: CodexResumeLaunchInput): CodexResumeLaunch | undefined {
  if (resume === undefined) return undefined;
  if (typeof resume === "string") return { strategy: "session-id", resumeArg: resume };
  if (resume.strategy === "session-id") return { strategy: "session-id", resumeArg: resume.resumeArg };
  if (resume.strategy === "last-in-cwd") return { strategy: "last-in-cwd" };
  return undefined;
}

function isPipedSshFallbackEnabled(): boolean {
  const value = process.env.CODEX_MUX_ALLOW_PIPED_SSH_FALLBACK?.trim().toLowerCase();
  return value === "true" || value === "1";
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

function sameTerminalSize(left: { cols: number; rows: number }, right: { cols: number; rows: number }): boolean {
  return left.cols === right.cols && left.rows === right.rows;
}
