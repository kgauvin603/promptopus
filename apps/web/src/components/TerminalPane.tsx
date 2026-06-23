import { useCallback, useEffect, useLayoutEffect, useRef, useState, type MouseEvent } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import type { SessionSummary, TerminalSize } from "@codex-mux/shared/protocol";
import {
  appendPausedOutput,
  canAutoAttachSession,
  canAttachSession,
  canTerminateSession,
  DEFAULT_TERMINAL_SIZE,
  emptyPausedOutputBuffer,
  formatSessionTimestamp,
  sessionInfoText,
  terminalSizeOrDefault,
  terminalSizesEqual,
  validTerminalSizeOrNull,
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
  onSaveAndClose(sessionId: string): void;
  onDelete(sessionId: string, mode: "delete-card" | "save-close-delete"): void;
  onForgetResume(input: { hostId: string; cwd: string; sessionName: string }): void;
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
  const terminalReadyRef = useRef(false);
  const pausedRef = useRef(false);
  const pausedOutputRef = useRef<PausedOutputBuffer>(emptyPausedOutputBuffer());
  const autoAttachSessionRef = useRef<string | null>(null);
  const lastSentSizeRef = useRef<TerminalSize | null>(null);
  const openFrameRef = useRef<number | null>(null);
  const resizeFrameRef = useRef<number | null>(null);
  const copyStatusTimerRef = useRef<number | null>(null);
  const subscribeOutputRef = useRef(props.subscribeOutput);
  const [attached, setAttached] = useState(false);
  const [terminalReady, setTerminalReady] = useState(false);
  const [paused, setPaused] = useState(false);
  const [pausedOutput, setPausedOutput] = useState<PausedOutputBuffer>(() => emptyPausedOutputBuffer());
  const [confirmTerminate, setConfirmTerminate] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [copyStatus, setCopyStatus] = useState<"idle" | "copied" | "failed">("idle");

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

  useEffect(() => {
    subscribeOutputRef.current = props.subscribeOutput;
  }, [props.subscribeOutput]);

  const resetPausedOutput = useCallback(() => {
    const empty = emptyPausedOutputBuffer();
    pausedOutputRef.current = empty;
    setPausedOutput(empty);
  }, []);

  const readTerminalSize = useCallback((): TerminalSize | null => {
    const terminal = terminalRef.current;
    if (!terminal) return null;
    return validTerminalSizeOrNull({ cols: terminal.cols, rows: terminal.rows });
  }, []);

  const fitTerminal = useCallback((): TerminalSize | null => {
    const terminal = terminalRef.current;
    const fitAddon = fitAddonRef.current;
    if (!terminal || !fitAddon) return null;

    try {
      fitAddon.fit();
      return readTerminalSize();
    } catch {
      return null;
    }
  }, [readTerminalSize]);

  const currentTerminalSize = useCallback((): TerminalSize => {
    return terminalSizeOrDefault(fitTerminal() ?? readTerminalSize());
  }, [fitTerminal, readTerminalSize]);

  const setAttachedState = useCallback((nextAttached: boolean) => {
    if (latestRef.current) latestRef.current.attached = nextAttached;
    setAttached(nextAttached);
  }, []);

  const sendResizeIfChanged = useCallback(() => {
    const size = fitTerminal();
    const latest = latestRef.current;
    if (!size || !latest || !latest.connected || !latest.attached || latest.status === "exited") return;
    if (terminalSizesEqual(lastSentSizeRef.current, size)) return;
    lastSentSizeRef.current = size;
    latest.onResize(latest.sessionId, size);
  }, [fitTerminal]);

  const scheduleResize = useCallback(() => {
    if (!terminalReadyRef.current || resizeFrameRef.current !== null) return;
    resizeFrameRef.current = window.requestAnimationFrame(() => {
      resizeFrameRef.current = null;
      sendResizeIfChanged();
    });
  }, [sendResizeIfChanged]);

  const attachPane = useCallback(() => {
    if (!terminalRef.current || !terminalReadyRef.current || !canAttachSession(props.session.status, props.connected)) return;
    const size = currentTerminalSize();
    props.onAttach(props.session.id, size);
    lastSentSizeRef.current = size;
    setAttachedState(true);
  }, [currentTerminalSize, props.connected, props.onAttach, props.session.id, props.session.status, setAttachedState]);

  const detachPane = useCallback(() => {
    props.onDetach(props.session.id);
    lastSentSizeRef.current = null;
    setAttachedState(false);
  }, [props.onDetach, props.session.id, setAttachedState]);

  const saveAndClosePane = useCallback(() => {
    props.onSaveAndClose(props.session.id);
    lastSentSizeRef.current = null;
    setAttachedState(false);
  }, [props.onSaveAndClose, props.session.id, setAttachedState]);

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

  const setTemporaryCopyStatus = useCallback((nextStatus: "copied" | "failed") => {
    if (copyStatusTimerRef.current !== null) window.clearTimeout(copyStatusTimerRef.current);
    setCopyStatus(nextStatus);
    copyStatusTimerRef.current = window.setTimeout(() => {
      copyStatusTimerRef.current = null;
      setCopyStatus("idle");
    }, 2_500);
  }, []);

  const copySessionInfo = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(sessionInfoText(props.session));
      setTemporaryCopyStatus("copied");
    } catch {
      setTemporaryCopyStatus("failed");
    }
  }, [props.session, setTemporaryCopyStatus]);

  useEffect(() => {
    if (!containerRef.current || terminalRef.current) return;
    const container = containerRef.current;
    terminalReadyRef.current = false;
    setTerminalReady(false);
    const terminal = new Terminal({
      cursorBlink: true,
      convertEol: true,
      fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
      fontSize: 13,
      cols: DEFAULT_TERMINAL_SIZE.cols,
      rows: DEFAULT_TERMINAL_SIZE.rows,
      overviewRulerWidth: 0,
      smoothScrollDuration: 0,
      scrollOnUserInput: true,
      theme: {
        background: "#0b1020",
        foreground: "#d8e2ff"
      },
      allowProposedApi: false
    });
    const fitAddon = new FitAddon();
    terminal.loadAddon(fitAddon);
    terminal.open(containerRef.current);
    suppressTerminalInputOverlays(container);
    terminalRef.current = terminal;
    fitAddonRef.current = fitAddon;

    openFrameRef.current = window.requestAnimationFrame(() => {
      openFrameRef.current = null;
      if (terminalRef.current !== terminal) return;
      suppressTerminalInputOverlays(container);
      fitTerminal();
      terminalReadyRef.current = true;
      setTerminalReady(true);
      scheduleResize();
    });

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
      scheduleResize();
    });
    resizeObserver.observe(container);

    return () => {
      if (openFrameRef.current !== null) {
        window.cancelAnimationFrame(openFrameRef.current);
        openFrameRef.current = null;
      }
      if (resizeFrameRef.current !== null) {
        window.cancelAnimationFrame(resizeFrameRef.current);
        resizeFrameRef.current = null;
      }
      resizeObserver.disconnect();
      dataDisposable.dispose();
      container.removeEventListener("focusin", focusListener);
      fitAddon.dispose();
      terminal.dispose();
      terminalRef.current = null;
      fitAddonRef.current = null;
      terminalReadyRef.current = false;
      if (copyStatusTimerRef.current !== null) {
        window.clearTimeout(copyStatusTimerRef.current);
        copyStatusTimerRef.current = null;
      }
    };
  }, [fitTerminal, scheduleResize]);

  useLayoutEffect(() => {
    scheduleResize();
  }, [props.fullscreen, scheduleResize, terminalReady]);

  useEffect(() => {
    if (props.fullscreen && terminalReady) terminalRef.current?.focus();
  }, [props.fullscreen, terminalReady]);

  useEffect(() => {
    autoAttachSessionRef.current = null;
    lastSentSizeRef.current = null;
    setAttachedState(false);
    setPaused(false);
    setConfirmTerminate(false);
    setConfirmDelete(false);
    setCopyStatus("idle");
    resetPausedOutput();
  }, [props.session.id, resetPausedOutput, setAttachedState]);

  useEffect(() => {
    if (!terminalReady) return;

    if (!props.connected) {
      autoAttachSessionRef.current = null;
      lastSentSizeRef.current = null;
      setAttachedState(false);
      return;
    }

    if (props.session.status === "exited") {
      lastSentSizeRef.current = null;
      setAttachedState(false);
      setConfirmTerminate(false);
      return;
    }

    if (!canAutoAttachSession(props.session.status, props.connected)) return;
    if (autoAttachSessionRef.current === props.session.id) return;
    autoAttachSessionRef.current = props.session.id;
    attachPane();
  }, [attachPane, props.connected, props.session.id, props.session.status, setAttachedState, terminalReady]);

  useEffect(() => {
    pausedRef.current = paused;
  }, [paused]);

  useEffect(() => {
    return subscribeOutputRef.current(props.session.id, (data) => {
      if (pausedRef.current) {
        const next = appendPausedOutput(pausedOutputRef.current, data);
        pausedOutputRef.current = next;
        setPausedOutput(next);
        return;
      }

      terminalRef.current?.write(data);
    });
  }, [props.session.id]);

  const handlePaneMouseDown = (event: MouseEvent<HTMLElement>) => {
    props.onFocus();
    const target = event.target instanceof HTMLElement ? event.target : null;
    if (target?.closest("button, input, select, a")) return;
    terminalRef.current?.focus();
  };

  const handleTerminate = () => {
    props.onTerminate(props.session.id);
    setConfirmTerminate(false);
    lastSentSizeRef.current = null;
    setAttachedState(false);
  };

  const handleForgetResume = () => {
    if (!props.session.isNamed) return;
    if (!window.confirm(`Forget saved Codex resume memory for "${props.session.name}"?`)) return;
    props.onForgetResume({
      hostId: props.session.hostId,
      cwd: props.session.cwd,
      sessionName: props.session.name
    });
  };

  const deleteCard = (mode: "delete-card" | "save-close-delete") => {
    props.onDelete(props.session.id, mode);
    setConfirmDelete(false);
    lastSentSizeRef.current = null;
    setAttachedState(false);
  };

  const isSavingResume = props.session.status === "saving-resume";
  const isSshCodexSession = props.session.adapter === "ssh-tmux-codex";
  const isRunning = ["connecting", "connected", "saving-resume"].includes(props.session.status);
  const saveCloseFailed = props.session.resumeStatus === "not-captured" && Boolean(props.session.errorMessage?.includes("Codex did not exit"));
  const attachDisabled = attached
    ? !props.connected
    : !terminalReady || !canAttachSession(props.session.status, props.connected);
  const terminateDisabled = !canTerminateSession(props.session.status);
  const paneTitleId = `terminal-title-${props.session.id}`;
  const terminalLabel = `Terminal output for ${props.session.name}`;
  const cardClass = ["terminal-card", props.focused ? "focused" : "", props.fullscreen ? "fullscreen" : ""].join(" ");
  const localStatus = props.connected ? (attached ? "attached" : "detached") : "offline";
  const attachActionLabel = attached && isSshCodexSession ? "Save & close" : attached ? "Detach" : "Attach";
  const attachAction = attached && isSshCodexSession ? saveAndClosePane : attached ? detachPane : attachPane;
  const destructiveLabel = saveCloseFailed ? "Force kill" : "Kill";
  const confirmDestructiveLabel = saveCloseFailed ? "Confirm force kill" : "Confirm kill";
  const copyStatusMessage = copyStatus === "copied"
    ? "Session info copied"
    : copyStatus === "failed"
      ? "Copy failed; clipboard permission was not available"
      : null;

  const pausedSummary = pausedOutput.chunks.length > 0
    ? `${pausedOutput.chunks.length} buffered${pausedOutput.droppedChunks > 0 ? `, ${pausedOutput.droppedChunks} dropped` : ""}`
    : "no buffered output";

  return (
    <section
      className={cardClass}
      onMouseDown={handlePaneMouseDown}
      onFocusCapture={props.onFocus}
      aria-labelledby={paneTitleId}
      aria-keyshortcuts={props.fullscreen ? "Escape" : undefined}
      tabIndex={0}
    >
      <header className="terminal-card-header">
        <div className="terminal-title-block">
          <strong id={paneTitleId}>{props.session.name}</strong>
          <span className="terminal-subtitle">{props.session.hostLabel}</span>
          <dl className="terminal-meta" aria-label={`Session details for ${props.session.name}`}>
            <div>
              <dt>CWD</dt>
              <dd title={props.session.cwd}>{props.session.cwd}</dd>
            </div>
            <div>
              <dt>tmux</dt>
              <dd title={props.session.tmuxName}>{props.session.tmuxName}</dd>
            </div>
            <div>
              <dt>Created</dt>
              <dd>{formatSessionTimestamp(props.session.createdAt)}</dd>
            </div>
            <div>
              <dt>Updated</dt>
              <dd>{formatSessionTimestamp(props.session.updatedAt)}</dd>
            </div>
          </dl>
        </div>
        <div className="terminal-actions">
          <span className={`status status-${props.session.status}`} aria-live="polite">Session: {props.session.status}</span>
          <span className={`status local-status ${attached ? "status-attached" : "status-detached"}`}>Pane: {localStatus}</span>
          {props.session.startedWithResume ? <span className="status status-resume">Resumed</span> : null}
          <button
            type="button"
            onClick={attachAction}
            disabled={attachDisabled || isSavingResume}
            aria-label={`${attachActionLabel} ${props.session.name}`}
          >
            {attachActionLabel}
          </button>
          <button
            type="button"
            onClick={paused ? resumeOutput : () => setPaused(true)}
            aria-pressed={paused}
            aria-label={`${paused ? "Resume" : "Pause"} rendering for ${props.session.name}`}
          >
            {paused ? "Resume" : "Pause"}
          </button>
          <button
            type="button"
            onClick={clearTerminal}
            title="Clear terminal display locally"
            aria-label={`Clear terminal display locally for ${props.session.name}`}
          >
            Clear
          </button>
          <button type="button" onClick={copySessionInfo} aria-label={`Copy session info for ${props.session.name}`}>
            Copy info
          </button>
          <button
            type="button"
            onClick={props.onToggleFullscreen}
            aria-pressed={props.fullscreen}
            aria-label={`${props.fullscreen ? "Exit fullscreen" : "Enter fullscreen"} for ${props.session.name}`}
          >
            {props.fullscreen ? "Exit full" : "Fullscreen"}
          </button>
          <button
            type="button"
            onClick={() => setConfirmDelete(true)}
            disabled={isSavingResume}
            aria-label={`Delete card for ${props.session.name}`}
          >
            Delete
          </button>
          {props.session.resumeStatus === "available" && props.session.isNamed ? (
            <button type="button" onClick={handleForgetResume} disabled={isSavingResume} aria-label={`Forget resume memory for ${props.session.name}`}>
              Forget resume
            </button>
          ) : null}
          {confirmTerminate ? (
            <>
              <button type="button" className="danger" onClick={handleTerminate} aria-label={`${confirmDestructiveLabel} ${props.session.name}`}>
                {confirmDestructiveLabel}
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
              aria-label={`${destructiveLabel} ${props.session.name}`}
            >
              {destructiveLabel}
            </button>
          )}
        </div>
      </header>
      <div className={`terminal-notices ${paused || props.session.errorMessage || copyStatusMessage || props.session.resumeStatus || confirmDelete ? "" : "empty"}`}>
        {copyStatusMessage ? <div className={`terminal-notice ${copyStatus === "failed" ? "error" : "success"}`} role="status">{copyStatusMessage}</div> : null}
        {paused ? <div className="terminal-notice" role="status">Rendering paused · {pausedSummary}</div> : null}
        {props.session.resumeStatus === "saving" ? <div className="terminal-notice" role="status">Saving...</div> : null}
        {props.session.resumeStatus === "available" ? (
          <div className="terminal-notice success" role="status">
            {props.session.resumeStrategy === "last-in-cwd"
              ? <>Resume saved via <code>{props.session.displayResumeCommand ?? "codex resume --last"}</code></>
              : <>Resume saved{props.session.resumeArgPreview ? <> · <code>{props.session.resumeArgPreview}</code></> : null}</>}
          </div>
        ) : null}
        {props.session.resumeStatus === "not-captured" ? (
          <div className="terminal-notice error" role="alert">
            {saveCloseFailed ? "Save failed: Codex did not exit" : "Resume not captured"}
            {saveCloseFailed ? <button type="button" onClick={saveAndClosePane}>Retry save & close</button> : null}
          </div>
        ) : null}
        {props.session.errorMessage ? <div className="terminal-notice error" role="alert">{props.session.errorMessage}</div> : null}
        {confirmDelete ? (
          <div className="terminal-notice delete-confirm" role="group" aria-label={`Delete ${props.session.name}`}>
            {isRunning ? (
              <>
                <span>Delete running session card?</span>
                <button type="button" onClick={() => deleteCard("save-close-delete")}>Save & close first</button>
                <button type="button" onClick={() => deleteCard("delete-card")}>Delete card only</button>
                <button type="button" onClick={() => setConfirmDelete(false)}>Cancel</button>
              </>
            ) : (
              <>
                <span>Delete this session card from codex-mux?</span>
                <button type="button" onClick={() => deleteCard("delete-card")}>Delete</button>
                <button type="button" onClick={() => setConfirmDelete(false)}>Cancel</button>
              </>
            )}
          </div>
        ) : null}
      </div>
      <div className="terminal-host" ref={containerRef} role="application" aria-label={terminalLabel} />
    </section>
  );
}

function suppressTerminalInputOverlays(container: HTMLElement): void {
  const textarea = container.querySelector<HTMLTextAreaElement>(".xterm-helper-textarea");
  if (!textarea) return;

  textarea.setAttribute("autocomplete", "off");
  textarea.setAttribute("autocorrect", "off");
  textarea.setAttribute("autocapitalize", "off");
  textarea.setAttribute("spellcheck", "false");
  textarea.setAttribute("data-codex-mux-terminal-input", "true");
  textarea.setAttribute("data-gramm", "false");
  textarea.setAttribute("data-gramm_editor", "false");
  textarea.setAttribute("data-enable-grammarly", "false");
  textarea.setAttribute("data-lt-active", "false");
  textarea.setAttribute("data-lt-toolbar", "false");
  textarea.setAttribute("data-sapling-ignore", "true");
  textarea.setAttribute("data-pwa-ignore", "true");
  textarea.setAttribute("data-1p-ignore", "true");
  textarea.setAttribute("data-lpignore", "true");
  textarea.setAttribute("data-bwignore", "true");
}
