import { spawn as spawnProcess } from "node:child_process";
import type { HostConfig } from "../../config/hostRegistry.js";
import { assertSafeSshAlias, normalizeRemotePath, parseCodexCommand, sanitizeTmuxName, shellQuote } from "../../utils/safeNames.js";
import type { TerminalExit, TerminalProcess } from "../TerminalProcess.js";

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

export interface SshTmuxOptions {
  host: HostConfig;
  cwd: string;
  tmuxName: string;
  cols: number;
  rows: number;
  sshBatchMode: boolean;
  mode: SshTmuxStartMode;
}

interface SshTmuxArgsOptions {
  host: HostConfig;
  cwd: string;
  tmuxName: string;
  sshBatchMode: boolean;
  mode: SshTmuxStartMode;
}

export type SshTmuxStartMode = "create-or-attach" | "attach-existing";

export class SshTmuxCodexProcess implements TerminalProcess {
  private readonly dataCallbacks = new Set<(data: string) => void>();
  private readonly exitCallbacks = new Set<(exit: TerminalExit) => void>();
  private ptyProcess: Awaited<ReturnType<NodePtyModule["spawn"]>> | undefined;
  private bufferedWrites: string[] = [];
  private pendingResize: { cols: number; rows: number } | undefined;
  private closed = false;

  constructor(private readonly options: SshTmuxOptions) {
    void this.start();
  }

  write(data: string): void {
    if (this.closed) return;
    if (!this.ptyProcess) {
      this.bufferedWrites.push(data);
      return;
    }
    this.ptyProcess.write(data);
  }

  resize(cols: number, rows: number): void {
    if (this.closed) return;
    if (!this.ptyProcess) {
      this.pendingResize = { cols, rows };
      return;
    }
    this.ptyProcess.resize(cols, rows);
    this.resizeRemoteTmuxSession(cols, rows);
  }

  dispose(): void {
    if (this.closed) return;
    this.closed = true;
    this.ptyProcess?.kill();
  }

  kill(): void {
    if (this.closed) return;
    this.closed = true;
    this.killRemoteTmuxSession();
    this.ptyProcess?.kill();
  }

  onData(callback: (data: string) => void): void {
    this.dataCallbacks.add(callback);
  }

  onExit(callback: (exit: TerminalExit) => void): void {
    this.exitCallbacks.add(callback);
  }

  private async start(): Promise<void> {
    try {
      const nodePty = (await import("node-pty")) as unknown as NodePtyModule;
      const { host, cwd, tmuxName, cols, rows, sshBatchMode, mode } = this.options;
      const args = buildSshTmuxCodexArgs({ host, cwd, tmuxName, sshBatchMode, mode });
      const remoteCommand = args[args.length - 1] ?? "";

      if (this.closed) return;
      this.emit(`\x1b[90mconnecting: ssh ${host.sshAlias} ${remoteCommand}\x1b[0m\r\n`);
      this.ptyProcess = nodePty.spawn("ssh", args, {
        name: "xterm-256color",
        cols,
        rows,
        cwd: process.cwd(),
        env: {
          ...process.env,
          TERM: "xterm-256color"
        }
      });
      if (this.closed) {
        this.ptyProcess.kill();
        return;
      }
      this.ptyProcess.onData((data) => this.emit(data));
      this.ptyProcess.onExit((event) => {
        this.closed = true;
        const signal = event.signal == null ? null : String(event.signal);
        for (const callback of this.exitCallbacks) callback({ exitCode: event.exitCode, signal });
      });
      if (this.pendingResize) {
        this.ptyProcess.resize(this.pendingResize.cols, this.pendingResize.rows);
        this.resizeRemoteTmuxSession(this.pendingResize.cols, this.pendingResize.rows);
        this.pendingResize = undefined;
      }
      for (const data of this.bufferedWrites) this.ptyProcess.write(data);
      this.bufferedWrites = [];
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.emit(`\r\n\x1b[31mfailed to start SSH tmux Codex adapter: ${message}\x1b[0m\r\n`);
      for (const callback of this.exitCallbacks) callback({ exitCode: 1, signal: null });
    }
  }

  private emit(data: string): void {
    for (const callback of this.dataCallbacks) callback(data);
  }

  private killRemoteTmuxSession(): void {
    const { host, tmuxName, sshBatchMode } = this.options;
    const args = buildSshTmuxKillSessionArgs({ host, tmuxName, sshBatchMode });
    const child = spawnProcess("ssh", args, {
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

  private resizeRemoteTmuxSession(cols: number, rows: number): void {
    const { host, tmuxName, sshBatchMode } = this.options;
    let args: string[];
    try {
      args = buildSshTmuxResizeSessionArgs({ host, tmuxName, sshBatchMode, cols, rows });
    } catch (error) {
      this.emit(`\r\n\x1b[31mfailed to build remote tmux resize command: ${error instanceof Error ? error.message : String(error)}\x1b[0m\r\n`);
      return;
    }

    const child = spawnProcess("ssh", args, {
      cwd: process.cwd(),
      env: {
        ...process.env,
        TERM: "xterm-256color"
      },
      stdio: ["ignore", "ignore", "pipe"]
    });

    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (data: string) => this.emit(data));
    child.on("error", (error) => {
      this.emit(`\r\n\x1b[31mfailed to request remote tmux resize: ${error.message}\x1b[0m\r\n`);
    });
  }
}

export function buildSshTmuxCodexArgs(options: SshTmuxArgsOptions): string[] {
  assertSafeSshAlias(options.host.sshAlias);
  const remoteCommand = options.mode === "attach-existing"
    ? buildRemoteTmuxAttachCommand(options.tmuxName)
    : buildRemoteTmuxCodexCommand(options.cwd, options.tmuxName, options.host.codexCommand);
  const args = buildSshBaseArgs({ allocateTty: true, sshBatchMode: options.sshBatchMode });
  args.push(options.host.sshAlias, remoteCommand);
  return args;
}

export function buildSshTmuxKillSessionArgs(options: Pick<SshTmuxArgsOptions, "host" | "tmuxName" | "sshBatchMode">): string[] {
  assertSafeSshAlias(options.host.sshAlias);
  const args = buildSshBaseArgs({ allocateTty: false, sshBatchMode: options.sshBatchMode });
  args.push(options.host.sshAlias, buildRemoteTmuxKillCommand(options.tmuxName));
  return args;
}

export function buildSshTmuxResizeSessionArgs(options: Pick<SshTmuxArgsOptions, "host" | "tmuxName" | "sshBatchMode"> & { cols: number; rows: number }): string[] {
  assertSafeSshAlias(options.host.sshAlias);
  const args = buildSshBaseArgs({ allocateTty: false, sshBatchMode: options.sshBatchMode });
  args.push(options.host.sshAlias, buildRemoteTmuxResizeCommand(options.tmuxName, options.cols, options.rows));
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

export function buildRemoteTmuxResizeCommand(tmuxName: string, cols: number, rows: number): string {
  assertRemoteTerminalSize(cols, rows);
  const safeTmuxName = sanitizeTmuxName(tmuxName);
  return `exec tmux resize-window -t ${shellQuote(safeTmuxName)} -x ${cols} -y ${rows}`;
}

export function buildRemoteTmuxCodexCommand(cwd: string, tmuxName: string, codexCommand: string): string {
  // Remote command is interpreted by the remote user's login shell. Keep all variable
  // parts quoted and never accept this command shape directly from the browser.
  const normalizedCwd = normalizeRemotePath(cwd);
  const safeTmuxName = sanitizeTmuxName(tmuxName);
  const codexArgv = parseCodexCommand(codexCommand).map((part) => shellQuote(part)).join(" ");
  const inner = `cd ${shellQuote(normalizedCwd)} && exec ${codexArgv}`;
  return `tmux new-session -A -s ${shellQuote(safeTmuxName)} ${shellQuote(inner)}`;
}

function assertRemoteTerminalSize(cols: number, rows: number): void {
  if (!Number.isInteger(cols) || cols < 20 || cols > 500) {
    throw new Error("terminal cols must be an integer between 20 and 500");
  }
  if (!Number.isInteger(rows) || rows < 5 || rows > 200) {
    throw new Error("terminal rows must be an integer between 5 and 200");
  }
}
