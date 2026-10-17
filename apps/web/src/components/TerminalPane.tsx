import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type MouseEvent } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import type { CodexContextStatus, PromptThresholdConfiguration, SessionSummary, SessionUsageSummary, TerminalSize } from "@promptopus/shared/protocol";
import type { PromptSendStatus, SendPromptInput } from "../hooks/useTerminalSocket.js";
import {
  buildReferencePrompt,
  defaultSpecificationFilename,
  evaluatePromptRisk,
  joinProjectRelativePath,
  normalizePromptThresholds,
  promptMetrics
} from "../prompt/promptSafety.js";
import {
  appendPausedOutput,
  canAutoAttachSession,
  canAttachSession,
  canRequestSaveAndClose,
  canSendPrompt,
  canTerminateSession,
  DEFAULT_TERMINAL_SIZE,
  emptyPausedOutputBuffer,
  formatSessionTimestamp,
  shouldShowSaveAndClose,
  sessionInfoText,
  terminalSizeOrDefault,
  terminalSizesEqual,
  validTerminalSizeOrNull,
  type PausedOutputBuffer
} from "./terminalPaneState.js";
import { completedTurnsDisplay, contextUsageDisplay } from "../usage/usageFormatting.js";

interface Props {
  session: SessionSummary;
  connected: boolean;
  focused: boolean;
  fullscreen: boolean;
  collapsed: boolean;
  layoutVersion: string;
  onFocus(): void;
  onToggleCollapsed(): void;
  onToggleFullscreen(): void;
  onInput(sessionId: string, data: string): void;
  onResize(sessionId: string, size: TerminalSize): void;
  onAttach(sessionId: string, size: TerminalSize): void;
  onDetach(sessionId: string): void;
  onSaveAndClose(sessionId: string): void;
  onSendPrompt(sessionId: string, input: SendPromptInput): void;
  promptThresholds: PromptThresholdConfiguration;
  codexContext: CodexContextStatus;
  usage: SessionUsageSummary | undefined;
  usageStale: boolean;
  promptSendStatus: PromptSendStatus;
  onDelete(sessionId: string, mode: "delete-card" | "save-close-delete"): void;
  onForgetResume(input: { hostId: string; cwd: string; sessionName: string }): void;
  onTerminate(sessionId: string): void;
  subscribeOutput(sessionId: string, handler: (data: string) => void): () => void;
}

const LARGE_DIRECT_PASTE_BYTES = 8 * 1024;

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
  const shellRef = useRef<HTMLDivElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const latestRef = useRef<LatestPaneState | null>(null);
  const terminalReadyRef = useRef(false);
  const collapsedRef = useRef(props.collapsed);
  const pausedRef = useRef(false);
  const pausedOutputRef = useRef<PausedOutputBuffer>(emptyPausedOutputBuffer());
  const autoAttachSessionRef = useRef<string | null>(null);
  const lastSentSizeRef = useRef<TerminalSize | null>(null);
  const openFrameRef = useRef<number | null>(null);
  const resizeFrameRef = useRef<number | null>(null);
  const pendingResizePassesRef = useRef(0);
  const copyStatusTimerRef = useRef<number | null>(null);
  const promptTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const subscribeOutputRef = useRef(props.subscribeOutput);
  const promptTitleId = useId();
  const [attached, setAttached] = useState(false);
  const [terminalReady, setTerminalReady] = useState(false);
  const [paused, setPaused] = useState(false);
  const [pausedOutput, setPausedOutput] = useState<PausedOutputBuffer>(() => emptyPausedOutputBuffer());
  const [confirmTerminate, setConfirmTerminate] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [copyStatus, setCopyStatus] = useState<"idle" | "copied" | "failed">("idle");
  const [promptModalOpen, setPromptModalOpen] = useState(false);
  const [promptText, setPromptText] = useState("");
  const [promptPressEnter, setPromptPressEnter] = useState(true);
  const [promptBracketedPaste, setPromptBracketedPaste] = useState(true);
  const [promptSubmitted, setPromptSubmitted] = useState(false);
  const [promptConfirmationOpen, setPromptConfirmationOpen] = useState(false);
  const [specDirectory, setSpecDirectory] = useState("");
  const [specFilename, setSpecFilename] = useState("");
  const [referenceInstruction, setReferenceInstruction] = useState("");
  const [promptAdvancedOpen, setPromptAdvancedOpen] = useState(false);
  const [showJumpToLatest, setShowJumpToLatest] = useState(false);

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

  useEffect(() => {
    collapsedRef.current = props.collapsed;
  }, [props.collapsed]);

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
    const container = containerRef.current;
    if (!terminal || !fitAddon) return null;
    if (!container) return null;

    const rect = container.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;

    try {
      fitAddon.fit();
      terminal.refresh(0, Math.max(0, terminal.rows - 1));
      return readTerminalSize();
    } catch {
      return null;
    }
  }, [readTerminalSize]);

  const currentTerminalSize = useCallback((): TerminalSize => {
    return terminalSizeOrDefault(fitTerminal() ?? readTerminalSize());
  }, [fitTerminal, readTerminalSize]);

  const isTerminalAtLatest = useCallback((): boolean => {
    const terminal = terminalRef.current;
    if (!terminal) return true;
    const buffer = terminal.buffer.active;
    return buffer.viewportY >= buffer.baseY - 1;
  }, []);

  const jumpToLatest = useCallback(() => {
    terminalRef.current?.scrollToBottom();
    setShowJumpToLatest(false);
  }, []);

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

  const scheduleResize = useCallback((passes = 2) => {
    if (!terminalReadyRef.current) return;
    pendingResizePassesRef.current = Math.max(pendingResizePassesRef.current, passes);
    if (resizeFrameRef.current !== null) return;

    const runResizePass = () => {
      resizeFrameRef.current = null;
      if (collapsedRef.current) {
        pendingResizePassesRef.current = 0;
        return;
      }
      sendResizeIfChanged();
      pendingResizePassesRef.current -= 1;
      if (pendingResizePassesRef.current > 0) {
        resizeFrameRef.current = window.requestAnimationFrame(runResizePass);
      }
    };

    resizeFrameRef.current = window.requestAnimationFrame(runResizePass);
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
      terminalRef.current?.write(buffered.chunks.join(""), () => {
        terminalRef.current?.scrollToBottom();
        setShowJumpToLatest(false);
      });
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

  const initializeSpecificationFields = useCallback((text: string) => {
    const thresholds = normalizePromptThresholds(props.promptThresholds);
    const filename = defaultSpecificationFilename(new Date(), text, thresholds.preferredSpecificationExtension);
    const relativePath = joinProjectRelativePath(thresholds.defaultSpecificationDirectory, filename);
    setSpecDirectory(thresholds.defaultSpecificationDirectory);
    setSpecFilename(filename);
    setReferenceInstruction(buildReferencePrompt(relativePath));
    setPromptAdvancedOpen(false);
  }, [props.promptThresholds]);

  const openPromptModal = useCallback((initialText = "") => {
    setPromptText(initialText);
    setPromptPressEnter(true);
    setPromptBracketedPaste(true);
    setPromptSubmitted(false);
    setPromptConfirmationOpen(false);
    initializeSpecificationFields(initialText);
    setPromptModalOpen(true);
  }, [initializeSpecificationFields]);

  const promptSending = props.promptSendStatus.state === "sending";

  const closePromptModal = useCallback(() => {
    if (promptSending) return;
    setPromptModalOpen(false);
    setPromptText("");
    setPromptSubmitted(false);
    setPromptConfirmationOpen(false);
  }, [promptSending]);

  const sendPromptFull = useCallback((confirmed = false) => {
    if (promptSending || promptText.trim().length === 0) return;
    const thresholds = normalizePromptThresholds(props.promptThresholds);
    const metrics = promptMetrics(promptText);
    const risk = evaluatePromptRisk(metrics, thresholds, props.codexContext);
    if (!confirmed && risk.confirmationRequired) {
      setPromptConfirmationOpen(true);
      return;
    }
    props.onSendPrompt(props.session.id, {
      data: promptText,
      pressEnter: promptPressEnter,
      bracketedPaste: promptBracketedPaste
    });
    setPromptSubmitted(true);
    setPromptConfirmationOpen(false);
  }, [promptBracketedPaste, promptPressEnter, promptSending, promptText, props]);

  const sendPromptReference = useCallback(() => {
    if (promptSending || promptText.trim().length === 0) return;
    props.onSendPrompt(props.session.id, {
      data: promptText,
      pressEnter: promptPressEnter,
      bracketedPaste: promptBracketedPaste,
      saveToProject: {
        destinationDirectory: specDirectory,
        filename: specFilename,
        referenceInstruction
      }
    });
    setPromptSubmitted(true);
    setPromptConfirmationOpen(false);
  }, [promptBracketedPaste, promptPressEnter, promptSending, promptText, props, referenceInstruction, specDirectory, specFilename]);

  useEffect(() => {
    if (!containerRef.current || terminalRef.current) return;
    const container = containerRef.current;
    const shell = shellRef.current;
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
        background: "#111827",
        foreground: "#e5e7eb"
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
    const scrollDisposable = terminal.onScroll(() => {
      setShowJumpToLatest(!isTerminalAtLatest());
    });

    const focusListener = () => {
      latestRef.current?.onFocus();
    };
    container.addEventListener("focusin", focusListener);

    const pasteListener = (event: ClipboardEvent) => {
      const pasted = event.clipboardData?.getData("text/plain") ?? "";
      if (new TextEncoder().encode(pasted).byteLength <= LARGE_DIRECT_PASTE_BYTES) return;
      event.preventDefault();
      event.stopPropagation();
      openPromptModal(pasted);
    };
    container.addEventListener("paste", pasteListener, true);

    const resizeObserver = new ResizeObserver(() => {
      scheduleResize(3);
    });
    resizeObserver.observe(container);
    if (shell) resizeObserver.observe(shell);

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
      scrollDisposable.dispose();
      container.removeEventListener("focusin", focusListener);
      container.removeEventListener("paste", pasteListener, true);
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
  }, [fitTerminal, isTerminalAtLatest, openPromptModal, scheduleResize]);

  useLayoutEffect(() => {
    if (props.collapsed) return;
    scheduleResize(3);
  }, [props.collapsed, props.fullscreen, props.layoutVersion, scheduleResize, terminalReady]);

  useEffect(() => {
    if (!promptModalOpen) return;
    window.setTimeout(() => promptTextareaRef.current?.focus(), 0);
  }, [promptModalOpen]);

  useEffect(() => {
    if (!promptModalOpen) return;

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || promptSending) return;
      event.preventDefault();
      closePromptModal();
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [closePromptModal, promptModalOpen, promptSending]);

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
    setPromptModalOpen(false);
    setPromptText("");
    setPromptSubmitted(false);
    setPromptConfirmationOpen(false);
    setShowJumpToLatest(false);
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

      const terminal = terminalRef.current;
      if (!terminal) return;
      const wasAtLatest = isTerminalAtLatest();
      terminal.write(data, () => {
        if (wasAtLatest) {
          terminal.scrollToBottom();
          setShowJumpToLatest(false);
        } else {
          setShowJumpToLatest(true);
        }
      });
    });
  }, [isTerminalAtLatest, props.session.id]);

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
  const isRunning = ["connecting", "connected", "saving-resume"].includes(props.session.status);
  const saveCloseFailed = props.session.resumeStatus === "not-captured" && Boolean(props.session.errorMessage?.includes("Codex did not exit"));
  const attachDisabled = attached
    ? !props.connected
    : !terminalReady || !canAttachSession(props.session.status, props.connected);
  const terminateDisabled = !canTerminateSession(props.session.status);
  const saveCloseVisible = shouldShowSaveAndClose(props.session);
  const saveCloseDisabled = !canRequestSaveAndClose(props.session, props.connected);
  const sendPromptDisabled = !canSendPrompt(props.session, props.connected, attached) || promptSending;
  const paneTitleId = `terminal-title-${props.session.id}`;
  const terminalHostId = `terminal-host-${props.session.id}`;
  const terminalLabel = `Terminal output for ${props.session.name}`;
  const cardClass = ["terminal-card", props.focused ? "focused" : "", props.fullscreen ? "fullscreen" : "", props.collapsed ? "collapsed" : ""].join(" ");
  const localStatus = props.connected ? (attached ? "attached" : "detached") : "offline";
  const attachActionLabel = attached ? "Detach" : "Attach";
  const attachAction = attached ? detachPane : attachPane;
  const saveCloseHelp = "Sends /quit to Codex, saves resume memory, and closes the session.";
  const sendPromptHelp = !props.connected
    ? "Socket is disconnected."
    : !attached && canAttachSession(props.session.status, props.connected)
      ? "Attach this session before sending a prompt."
      : props.session.status === "exited" || props.session.status === "deleted"
        ? "Session is not running."
        : props.session.status === "error"
          ? "Session is in an error state and cannot accept input."
          : "Send a large prompt safely through chunked terminal input.";
  const destructiveLabel = saveCloseFailed ? "Force kill" : "Kill";
  const confirmDestructiveLabel = saveCloseFailed ? "Confirm force kill" : "Confirm kill";
  const copyStatusMessage = copyStatus === "copied"
    ? "Session info copied"
    : copyStatus === "failed"
      ? "Copy failed; clipboard permission was not available"
      : null;
  const safePromptThresholds = normalizePromptThresholds(props.promptThresholds);
  const currentPromptMetrics = promptMetrics(promptText);
  const promptRisk = evaluatePromptRisk(currentPromptMetrics, safePromptThresholds, props.codexContext);
  const promptDestinationRelativePath = joinProjectRelativePath(specDirectory || safePromptThresholds.defaultSpecificationDirectory, specFilename || "specification.md");
  const promptDestinationPath = props.session.adapter === "local-tmux-codex"
    ? `${props.session.cwd.replace(/\/+$/g, "")}/${promptDestinationRelativePath}`
    : promptDestinationRelativePath;
  const saveReferenceDisabled = promptSending
    || currentPromptMetrics.bytes === 0
    || props.session.adapter !== "local-tmux-codex"
    || specDirectory.trim().length === 0
    || specFilename.trim().length === 0
    || referenceInstruction.trim().length === 0;

  const pausedSummary = pausedOutput.chunks.length > 0
    ? `${pausedOutput.chunks.length} buffered${pausedOutput.droppedChunks > 0 ? `, ${pausedOutput.droppedChunks} dropped` : ""}`
    : "no buffered output";
  const promptProgressText = !promptSubmitted
    ? null
    : props.promptSendStatus.state === "sending"
    ? `Sending... ${props.promptSendStatus.sentBytes} / ${props.promptSendStatus.totalBytes} bytes`
    : props.promptSendStatus.state === "success"
      ? props.promptSendStatus.savedSpecification
        ? `Specification saved to ${props.promptSendStatus.savedSpecification.relativePath}; reference prompt sent.`
        : "Prompt sent."
      : props.promptSendStatus.state === "error"
        ? props.promptSendStatus.message
      : null;
  const contextUsage = contextUsageDisplay(props.usage, props.usageStale);
  const turnUsage = completedTurnsDisplay(props.usage, props.usageStale);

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
          <div className="terminal-identity-row">
            <span className="session-icon" aria-hidden="true" />
            <div className="terminal-name-block">
              <strong id={paneTitleId} title={props.session.name}>{props.session.name}</strong>
              <span className="terminal-subtitle" title={props.session.hostLabel}>{props.session.hostLabel}</span>
            </div>
          </div>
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
          <dl className="terminal-usage-metrics" aria-label={`Codex usage for ${props.session.name}`}>
            <div>
              <dt>Trace</dt>
              <dd title={[props.session.telemetry?.codexVersion, props.session.adapter, props.session.telemetry?.endpoint, props.session.telemetry?.threadId ? "Thread mapped" : "Thread unavailable", props.session.telemetry?.collectorInitialized ? "Collector initialized" : "Collector pending", props.session.telemetry?.tunnelState ? `SSH tunnel ${props.session.telemetry.tunnelState}` : undefined, props.session.telemetry?.lastTokenEventAt ? `Token ${props.session.telemetry.lastTokenEventAt}` : undefined, props.session.telemetry?.lastCompletedTurnEventAt ? `Turn ${props.session.telemetry.lastCompletedTurnEventAt}` : undefined, props.session.telemetry?.failureReason].filter(Boolean).join(" · ") || "Legacy session requires restart"}>{props.session.telemetry?.traceEnabled === false ? "Unavailable" : props.session.telemetry?.state === "connected" ? props.session.telemetry.collectorInitialized ? "Active" : "Starting" : props.session.telemetry?.state === "connecting" ? "Starting" : props.session.telemetry?.state === "disconnected" ? "Reconnecting" : props.session.telemetry?.state === "unavailable" ? "Unavailable" : props.session.telemetry ? "Stale" : "Restart required"}</dd>
            </div>
            <div className="terminal-context-metric">
              <dt>Context</dt>
              <dd title={contextUsage.title}>
                {contextUsage.percent === null ? (
                  <span className="usage-unavailable">{contextUsage.label}</span>
                ) : (
                  <>
                    <span className={contextUsage.critical ? "context-progress critical" : "context-progress"} aria-hidden="true">
                      <span style={{ width: `${contextUsage.percent}%` }} />
                    </span>
                    <span>{contextUsage.label}</span>
                  </>
                )}
              </dd>
            </div>
            <div>
              <dt>Turns</dt>
              <dd title={turnUsage.title}>{turnUsage.label}</dd>
            </div>
          </dl>
          {props.usage?.context.state === "unavailable" ? (
            <div className="telemetry-diagnostic" role="status">
              {props.usage.context.message}
            </div>
          ) : null}
        </div>
        <div className="terminal-actions">
          <span className={`status status-${props.session.status}`} aria-live="polite">Session: {props.session.status}</span>
          <span className={`status local-status ${attached ? "status-attached" : "status-detached"}`}>Pane: {localStatus}</span>
          {props.session.startedWithResume ? <span className="status status-resume">Resumed</span> : null}
          <button
            type="button"
            className={attached ? "primary-action" : undefined}
            onClick={attachAction}
            disabled={attachDisabled || isSavingResume}
            aria-label={`${attachActionLabel} ${props.session.name}`}
          >
            {attachActionLabel}
          </button>
          {saveCloseVisible ? (
            <button
              type="button"
              onClick={saveAndClosePane}
              disabled={saveCloseDisabled}
              title={saveCloseHelp}
              aria-label={`Save & close ${props.session.name}. ${saveCloseHelp}`}
            >
              Save & close
            </button>
          ) : null}
          <button
            type="button"
            onClick={() => openPromptModal()}
            disabled={sendPromptDisabled}
            title={sendPromptHelp}
            aria-label={`Send prompt to ${props.session.name}. ${sendPromptHelp}`}
          >
            Send prompt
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
            onClick={props.onToggleCollapsed}
            aria-expanded={!props.collapsed}
            aria-controls={terminalHostId}
            aria-label={`${props.collapsed ? "Expand" : "Collapse"} terminal viewport for ${props.session.name}`}
          >
            {props.collapsed ? "Expand" : "Collapse"}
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
                <span>Delete this session card from Promptopus?</span>
                <button type="button" onClick={() => deleteCard("delete-card")}>Delete</button>
                <button type="button" onClick={() => setConfirmDelete(false)}>Cancel</button>
              </>
            )}
          </div>
        ) : null}
      </div>
      {promptModalOpen ? (
        <div className="prompt-modal-backdrop" role="presentation">
          <section
            className="prompt-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby={promptTitleId}
          >
            <header className="prompt-modal-header">
              <h2 id={promptTitleId}>Send prompt</h2>
              <button type="button" onClick={closePromptModal} disabled={promptSending} aria-label="Close Send prompt">
                Close
              </button>
            </header>
            <label className="prompt-textarea-label">
              <span>Prompt</span>
              <textarea
                ref={promptTextareaRef}
                value={promptText}
                onChange={(event) => setPromptText(event.target.value)}
                className="prompt-textarea"
                disabled={promptSending}
              />
            </label>
            <div className="prompt-counts" aria-label="Prompt size">
              <span>{currentPromptMetrics.characters} characters</span>
              <span>{currentPromptMetrics.bytes} bytes</span>
              <span>{currentPromptMetrics.lines} lines</span>
              <span>Estimated tokens: ~{currentPromptMetrics.estimatedTokens.toLocaleString()}</span>
            </div>
            <div className="prompt-context-status" role="status">
              {props.codexContext.state === "available" && props.codexContext.remainingTokens && props.codexContext.contextWindowTokens
                ? `Context: approximately ${props.codexContext.remainingTokens.toLocaleString()} of ${props.codexContext.contextWindowTokens.toLocaleString()} tokens remaining`
                : props.codexContext.message}
            </div>
            {promptRisk.warnings.length > 0 ? (
              <div className="prompt-warnings" role="status" aria-label="Prompt size and context warnings" tabIndex={0}>
                {promptRisk.warnings.map((warning, index) => (
                  <div key={`${warning.severity}-${index}`} className={`prompt-warning prompt-warning-${warning.severity}`}>
                    <strong>{warning.severity}</strong>
                    <span>{warning.message}</span>
                  </div>
                ))}
              </div>
            ) : null}
            <div className="prompt-options">
              <label className="checkbox-label">
                <input
                  type="checkbox"
                  checked={promptBracketedPaste}
                  onChange={(event) => setPromptBracketedPaste(event.target.checked)}
                  disabled={promptSending}
                />
                <span>Use bracketed paste</span>
              </label>
              <label className="checkbox-label">
                <input
                  type="checkbox"
                  checked={promptPressEnter}
                  onChange={(event) => setPromptPressEnter(event.target.checked)}
                  disabled={promptSending}
                />
                <span>Press Enter after sending</span>
              </label>
            </div>
            <details
              className="prompt-advanced"
              open={promptAdvancedOpen}
              onToggle={(event) => setPromptAdvancedOpen(event.currentTarget.open)}
            >
              <summary>Save to project options</summary>
              <p>
                Save the full prompt in the selected local project and send Codex a shorter reference prompt.
                {props.session.adapter !== "local-tmux-codex" ? " This option is available for local Mac project sessions." : ""}
              </p>
              <label>
                <span>Destination directory</span>
                <input
                  type="text"
                  value={specDirectory}
                  onChange={(event) => {
                    const next = event.target.value;
                    setSpecDirectory(next);
                    setReferenceInstruction(buildReferencePrompt(joinProjectRelativePath(next, specFilename || "specification.md")));
                  }}
                  disabled={promptSending}
                />
              </label>
              <label>
                <span>Filename</span>
                <input
                  type="text"
                  value={specFilename}
                  onChange={(event) => {
                    const next = event.target.value;
                    setSpecFilename(next);
                    setReferenceInstruction(buildReferencePrompt(joinProjectRelativePath(specDirectory, next || "specification.md")));
                  }}
                  disabled={promptSending}
                />
              </label>
              <label>
                <span>Reference instruction</span>
                <textarea
                  value={referenceInstruction}
                  onChange={(event) => setReferenceInstruction(event.target.value)}
                  className="prompt-reference-textarea"
                  disabled={promptSending}
                />
              </label>
              <div className="prompt-destination" aria-label="Resolved specification destination">
                Destination: <code>{promptDestinationPath}</code>
              </div>
            </details>
            {promptConfirmationOpen ? (
              <section className="prompt-confirmation" role="alertdialog" aria-label="Confirm large prompt send" tabIndex={0}>
                <h3>Confirm large prompt</h3>
                <dl>
                  <div><dt>Estimated tokens</dt><dd>~{currentPromptMetrics.estimatedTokens.toLocaleString()}</dd></div>
                  <div><dt>Size</dt><dd>{currentPromptMetrics.characters} characters, {currentPromptMetrics.bytes} bytes, {currentPromptMetrics.lines} lines</dd></div>
                  <div><dt>Context</dt><dd>{props.codexContext.message}</dd></div>
                  <div><dt>Thresholds</dt><dd>{safePromptThresholds.advisoryTokenThreshold.toLocaleString()} advisory, {safePromptThresholds.strongWarningTokenThreshold.toLocaleString()} warning, {safePromptThresholds.confirmationRequiredTokenThreshold.toLocaleString()} confirmation tokens</dd></div>
                  <div><dt>Delivery</dt><dd>{promptBracketedPaste ? "Bracketed paste enabled" : "Bracketed paste disabled"}; {promptPressEnter ? "Enter will be sent" : "Enter will not be sent"}</dd></div>
                </dl>
              </section>
            ) : null}
            {promptProgressText ? (
              <div
                className={`prompt-result ${props.promptSendStatus.state === "error" ? "error" : props.promptSendStatus.state === "success" ? "success" : ""}`}
                role={props.promptSendStatus.state === "error" ? "alert" : "status"}
              >
                {promptProgressText}
              </div>
            ) : null}
            <footer className="prompt-modal-actions">
              {promptConfirmationOpen ? (
                <>
                  <button type="button" onClick={() => sendPromptFull(true)} disabled={promptSending || currentPromptMetrics.bytes === 0}>
                    {promptSending ? "Sending..." : "Send full prompt"}
                  </button>
                  <button type="button" onClick={sendPromptReference} disabled={saveReferenceDisabled}>
                    Save to project and send reference
                  </button>
                  <button type="button" onClick={() => setPromptConfirmationOpen(false)} disabled={promptSending}>
                    Return to edit
                  </button>
                </>
              ) : (
                <>
                  <button type="button" onClick={() => sendPromptFull(false)} disabled={promptSending || currentPromptMetrics.bytes === 0}>
                    {promptSending ? "Sending..." : "Send"}
                  </button>
                  <button type="button" onClick={sendPromptReference} disabled={saveReferenceDisabled}>
                    Save to project and send reference
                  </button>
                </>
              )}
              <button type="button" onClick={closePromptModal} disabled={promptSending}>
                Cancel
              </button>
            </footer>
          </section>
        </div>
      ) : null}
      <div className="terminal-shell" ref={shellRef} aria-hidden={props.collapsed ? "true" : undefined}>
        <div id={terminalHostId} className="terminal-host" ref={containerRef} role="application" aria-label={terminalLabel} />
        {showJumpToLatest && !props.collapsed ? (
          <button
            type="button"
            className="jump-to-latest"
            onClick={jumpToLatest}
            aria-label={`Jump to latest output for ${props.session.name}`}
          >
            Jump to latest
          </button>
        ) : null}
      </div>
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
