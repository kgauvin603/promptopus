import { useCallback, useEffect, useLayoutEffect, useRef, useState, type MouseEvent } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import type { SessionSummary, TerminalSize } from "@codex-mux/shared/protocol";
import {
  appendPausedOutput,
  canAutoAttachSession,
  canAttachSession,
  canTerminateSession,
  emptyPausedOutputBuffer,
  type PausedOutputBuffer
} from "./terminalPaneState.js";

interface Props {
  session: SessionSummary;
  connected: boolean;
  focused: boolean;
  fullscreen: boolean;
  onFocus(): void;
  onToggleFullscreen(): void;
  onInput(sessionId: string, data: string): void;
  onResize(sessionId: string, size: TerminalSize): void;
  onAttach(sessionId: string, size: TerminalSize): void;
  onDetach(sessionId: string): void;
  onTerminate(sessionId: string): void;
  subscribeOutput(sessionId: string, handler: (data: string) => void): () => void;
}

interface LatestPaneState {
  sessionId: string;
  status: SessionSummary["status"];
  connected: boolean;
  focused: boolean;
  attached: boolean;
  onFocus(): void;
  onInput(sessionId: string, data: string): void;
  onResize(sessionId: string, size: TerminalSize): void;
}

export function TerminalPane(props: Props) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const latestRef = useRef<LatestPaneState | null>(null);
  const pausedRef = useRef(false);
  const pausedOutputRef = useRef<PausedOutputBuffer>(emptyPausedOutputBuffer());
  const autoAttachSessionRef = useRef<string | null>(null);
  const [attached, setAttached] = useState(false);
  const [paused, setPaused] = useState(false);
  const [pausedOutput, setPausedOutput] = useState<PausedOutputBuffer>(() => emptyPausedOutputBuffer());
  const [confirmTerminate, setConfirmTerminate] = useState(false);

  latestRef.current = {
    sessionId: props.session.id,
    status: props.session.status,
    connected: props.connected,
    focused: props.focused,
    attached,
    onFocus: props.onFocus,
    onInput: props.onInput,
    onResize: props.onResize
  };

  const resetPausedOutput = useCallback(() => {
    const empty = emptyPausedOutputBuffer();
    pausedOutputRef.current = empty;
    setPausedOutput(empty);
  }, []);

  const fitTerminal = useCallback((): TerminalSize | null => {
    const terminal = terminalRef.current;
    const fitAddon = fitAddonRef.current;
    if (!terminal || !fitAddon) return null;

    try {
      fitAddon.fit();
      return { cols: terminal.cols, rows: terminal.rows };
    } catch {
      return null;
    }
  }, []);

  const currentTerminalSize = useCallback((): TerminalSize => {
    const fitted = fitTerminal();
    if (fitted) return fitted;
    const terminal = terminalRef.current;
    return terminal ? { cols: terminal.cols, rows: terminal.rows } : { cols: 120, rows: 32 };
  }, [fitTerminal]);

  const attachPane = useCallback(() => {
    if (!terminalRef.current || !canAttachSession(props.session.status, props.connected)) return;
    props.onAttach(props.session.id, currentTerminalSize());
    setAttached(true);
  }, [currentTerminalSize, props.connected, props.onAttach, props.session.id, props.session.status]);

  const detachPane = useCallback(() => {
    props.onDetach(props.session.id);
    setAttached(false);
  }, [props.onDetach, props.session.id]);

  const resumeOutput = useCallback(() => {
    const buffered = pausedOutputRef.current;
    if (buffered.chunks.length > 0) {
      terminalRef.current?.write(buffered.chunks.join(""));
    }
    resetPausedOutput();
    setPaused(false);
  }, [resetPausedOutput]);

  const clearTerminal = useCallback(() => {
    terminalRef.current?.clear();
    resetPausedOutput();
  }, [resetPausedOutput]);

  useEffect(() => {
    if (!containerRef.current || terminalRef.current) return;
    const container = containerRef.current;
    const terminal = new Terminal({
      cursorBlink: true,
      convertEol: true,
      fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
      fontSize: 13,
      theme: {
        background: "#0b1020",
        foreground: "#d8e2ff"
      },
      allowProposedApi: false
    });
    const fitAddon = new FitAddon();
    terminal.loadAddon(fitAddon);
    terminal.open(containerRef.current);
    terminalRef.current = terminal;
    fitAddonRef.current = fitAddon;
    fitTerminal();

    const dataDisposable = terminal.onData((data) => {
      const latest = latestRef.current;
      if (!latest || !latest.connected || !latest.attached || !latest.focused || latest.status === "exited") return;
      latest.onInput(latest.sessionId, data);
    });

    const focusListener = () => {
      latestRef.current?.onFocus();
    };
    container.addEventListener("focusin", focusListener);

    const resizeObserver = new ResizeObserver(() => {
      const size = fitTerminal();
      const latest = latestRef.current;
      if (!size || !latest || !latest.connected || !latest.attached || latest.status === "exited") return;
      latest.onResize(latest.sessionId, size);
    });
    resizeObserver.observe(container);

    return () => {
      resizeObserver.disconnect();
      dataDisposable.dispose();
      container.removeEventListener("focusin", focusListener);
      terminal.dispose();
      terminalRef.current = null;
      fitAddonRef.current = null;
    };
  }, [fitTerminal, props.session.id]);

  useLayoutEffect(() => {
    const frame = window.requestAnimationFrame(() => {
      const size = fitTerminal();
      const latest = latestRef.current;
      if (!size || !latest || !latest.connected || !latest.attached || latest.status === "exited") return;
      latest.onResize(latest.sessionId, size);
    });

    return () => window.cancelAnimationFrame(frame);
  }, [fitTerminal, props.fullscreen]);

  useEffect(() => {
    autoAttachSessionRef.current = null;
    setAttached(false);
    setPaused(false);
    setConfirmTerminate(false);
    resetPausedOutput();
  }, [props.session.id, resetPausedOutput]);

  useEffect(() => {
    if (!props.connected) {
      autoAttachSessionRef.current = null;
      setAttached(false);
      return;
    }

    if (props.session.status === "exited") {
      setAttached(false);
      setConfirmTerminate(false);
      return;
    }

    if (!canAutoAttachSession(props.session.status, props.connected)) return;
    if (autoAttachSessionRef.current === props.session.id) return;
    autoAttachSessionRef.current = props.session.id;
    attachPane();
  }, [attachPane, props.connected, props.session.id, props.session.status]);

  useEffect(() => {
    pausedRef.current = paused;
  }, [paused]);

  useEffect(() => {
    return props.subscribeOutput(props.session.id, (data) => {
      if (pausedRef.current) {
        const next = appendPausedOutput(pausedOutputRef.current, data);
        pausedOutputRef.current = next;
        setPausedOutput(next);
        return;
      }

      terminalRef.current?.write(data);
    });
  }, [props.session.id, props.subscribeOutput]);

  const handlePaneMouseDown = (event: MouseEvent<HTMLElement>) => {
    props.onFocus();
    const target = event.target instanceof HTMLElement ? event.target : null;
    if (target?.closest("button, input, select, a")) return;
    terminalRef.current?.focus();
  };

  const handleTerminate = () => {
    props.onTerminate(props.session.id);
    setConfirmTerminate(false);
    setAttached(false);
  };

  const attachDisabled = attached
    ? !props.connected
    : !canAttachSession(props.session.status, props.connected);
  const terminateDisabled = !canTerminateSession(props.session.status);
  const paneTitleId = `terminal-title-${props.session.id}`;
  const terminalLabel = `Terminal output for ${props.session.name}`;
  const cardClass = ["terminal-card", props.focused ? "focused" : "", props.fullscreen ? "fullscreen" : ""].join(" ");
  const localStatus = props.connected ? (attached ? "attached" : "detached") : "offline";

  const pausedSummary = pausedOutput.chunks.length > 0
    ? `${pausedOutput.chunks.length} buffered${pausedOutput.droppedChunks > 0 ? `, ${pausedOutput.droppedChunks} dropped` : ""}`
    : "no buffered output";

  return (
    <section
      className={cardClass}
      onMouseDown={handlePaneMouseDown}
      onFocusCapture={props.onFocus}
      aria-labelledby={paneTitleId}
      tabIndex={0}
    >
      <header className="terminal-card-header">
        <div>
          <strong id={paneTitleId}>{props.session.name}</strong>
          <span>{props.session.hostLabel} · {props.session.cwd}</span>
        </div>
        <div className="terminal-actions">
          <span className={`status status-${props.session.status}`} aria-live="polite">{props.session.status}</span>
          <span className={`status local-status ${attached ? "status-attached" : "status-detached"}`}>{localStatus}</span>
          <button
            type="button"
            onClick={attached ? detachPane : attachPane}
            disabled={attachDisabled}
            aria-label={`${attached ? "Detach" : "Attach"} ${props.session.name}`}
          >
            {attached ? "Detach" : "Attach"}
          </button>
          <button
            type="button"
            onClick={paused ? resumeOutput : () => setPaused(true)}
            aria-pressed={paused}
            aria-label={`${paused ? "Resume" : "Pause"} rendering for ${props.session.name}`}
          >
            {paused ? "Resume" : "Pause"}
          </button>
          <button type="button" onClick={clearTerminal} aria-label={`Clear terminal for ${props.session.name}`}>
            Clear
          </button>
          <button
            type="button"
            onClick={props.onToggleFullscreen}
            aria-pressed={props.fullscreen}
            aria-label={`${props.fullscreen ? "Exit fullscreen" : "Enter fullscreen"} for ${props.session.name}`}
          >
            {props.fullscreen ? "Grid" : "Full"}
          </button>
          {confirmTerminate ? (
            <>
              <button type="button" className="danger" onClick={handleTerminate} aria-label={`Confirm kill ${props.session.name}`}>
                Confirm kill
              </button>
              <button type="button" onClick={() => setConfirmTerminate(false)} aria-label={`Cancel kill ${props.session.name}`}>
                Cancel
              </button>
            </>
          ) : (
            <button
              type="button"
              className="danger"
              onClick={() => setConfirmTerminate(true)}
              disabled={terminateDisabled}
              aria-label={`Kill ${props.session.name}`}
            >
              Kill
            </button>
          )}
        </div>
      </header>
      <div className={`terminal-notices ${paused || props.session.errorMessage ? "" : "empty"}`}>
        {paused ? <div className="terminal-notice" role="status">Rendering paused · {pausedSummary}</div> : null}
        {props.session.errorMessage ? <div className="terminal-notice error" role="alert">{props.session.errorMessage}</div> : null}
      </div>
      <div className="terminal-host" ref={containerRef} role="application" aria-label={terminalLabel} />
    </section>
  );
}
