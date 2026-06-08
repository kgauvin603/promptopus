import type { TerminalExit, TerminalProcess } from "../TerminalProcess.js";

const MOCK_RESIZE_DEBUG_ENV = "CODEX_MUX_MOCK_RESIZE_DEBUG";

export class MockTerminalProcess implements TerminalProcess {
  private dataCallbacks = new Set<(data: string) => void>();
  private exitCallbacks = new Set<(exit: TerminalExit) => void>();
  private interval: NodeJS.Timeout | undefined;
  private pendingOutput: string[] = [];
  private closed = false;
  private readonly debugResize = isMockResizeDebugEnabled();

  constructor(private readonly name: string, private readonly cwd: string) {
    this.emit(`\x1b[32mMock Codex session ready\x1b[0m\r\n`);
    this.emit(`name=${name} cwd=${cwd}\r\n`);
    this.emit(`Type anything and it will echo back. Use terminate to close.\r\n\r\n`);
    this.interval = setInterval(() => {
      this.emit(`\x1b[90m${new Date().toLocaleTimeString()} mock heartbeat for ${name}\x1b[0m\r\n`);
    }, 4000);
  }

  write(data: string): void {
    if (this.closed) return;
    if (data === "\u0003") {
      this.emit("^C\r\n");
      return;
    }
    this.emit(data.replace(/\n/g, "\r\n"));
  }

  resize(cols: number, rows: number): void {
    if (this.closed) return;
    if (!this.debugResize) return;
    this.emit(`\r\n\x1b[90mresized to ${cols}x${rows}\x1b[0m\r\n`);
  }

  dispose(): void {
    if (this.closed) return;
    this.closed = true;
    this.clearHeartbeat();
  }

  kill(): void {
    if (this.closed) return;
    this.closed = true;
    this.clearHeartbeat();
    this.emit("\r\nmock session terminated\r\n");
    for (const callback of this.exitCallbacks) callback({ exitCode: 0, signal: null });
  }

  onData(callback: (data: string) => void): void {
    this.dataCallbacks.add(callback);
    for (const data of this.pendingOutput) callback(data);
    this.pendingOutput = [];
  }

  onExit(callback: (exit: TerminalExit) => void): void {
    this.exitCallbacks.add(callback);
  }

  private emit(data: string): void {
    if (this.dataCallbacks.size === 0) {
      this.pendingOutput.push(data);
      return;
    }
    for (const callback of this.dataCallbacks) callback(data);
  }

  private clearHeartbeat(): void {
    if (!this.interval) return;
    clearInterval(this.interval);
    this.interval = undefined;
  }
}

function isMockResizeDebugEnabled(): boolean {
  return process.env[MOCK_RESIZE_DEBUG_ENV] === "1" || process.env[MOCK_RESIZE_DEBUG_ENV] === "true";
}
