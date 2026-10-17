import { FormEvent, useEffect, useMemo, useState } from "react";
import type { CodexResumeMemory, HostDiagnosticCheck, HostSummary, TerminalSize } from "@promptopus/shared/protocol";
import type { CreateSessionOptions, PreflightFailure } from "../hooks/useTerminalSocket.js";
import { isAtLiveSessionLimit, maxLiveSessionsMessage } from "./workbenchState.js";

interface Props {
  hosts: HostSummary[];
  resumeMemory: CodexResumeMemory[];
  disabled: boolean;
  socketMessage: string | null;
  liveSessionCount: number;
  maxLiveSessions: number;
  preflightFailure: PreflightFailure | null;
  onCreate(input: { hostId: string; cwd: string; name?: string; size: TerminalSize }, options?: CreateSessionOptions): void;
  onDismissPreflight(): void;
  onStartAnyway(): void;
}

export function SessionCreateForm({
  hosts,
  resumeMemory,
  disabled,
  socketMessage,
  liveSessionCount,
  maxLiveSessions,
  preflightFailure,
  onCreate,
  onDismissPreflight,
  onStartAnyway
}: Props) {
  const enabledHosts = useMemo(() => hosts.filter((host) => host.enabled), [hosts]);
  const [hostId, setHostId] = useState("");
  const selectedHost = enabledHosts.find((host) => host.id === hostId) ?? enabledHosts[0];
  const [cwd, setCwd] = useState("/tmp");
  const [name, setName] = useState("");
  const [resumePrevious, setResumePrevious] = useState(true);
  const trimmedName = name.trim();
  const atLiveSessionLimit = isAtLiveSessionLimit(liveSessionCount, maxLiveSessions);
  const startDisabled = disabled || !selectedHost || atLiveSessionLimit;
  const matchingResume = selectedHost && trimmedName
    ? resumeMemory.find((memory) =>
        memory.status === "available" &&
        memory.hostId === selectedHost.id &&
        memory.cwd === cwd &&
        memory.sessionName === trimmedName)
    : undefined;
  const sameCwdResumeNames = selectedHost
    ? new Set(resumeMemory
        .filter((memory) =>
          memory.status === "available" &&
          memory.hostId === selectedHost.id &&
          memory.cwd === cwd)
        .map((memory) => memory.sessionName))
    : new Set<string>();
  const differentNameResumeNames = [...sameCwdResumeNames].filter((sessionName) => sessionName !== trimmedName);
  const showLastInCwdCaution = Boolean(
    matchingResume?.strategy === "last-in-cwd" &&
    differentNameResumeNames.length > 0
  );
  const selectedIsLocal = selectedHost?.adapter === "local-tmux-codex" || selectedHost?.adapter === "local-tmux-claude";
  const selectedIsClaude = selectedHost?.adapter === "local-tmux-claude" || selectedHost?.adapter === "ssh-tmux-claude";

  useEffect(() => {
    if (enabledHosts.length === 0) {
      setHostId("");
      return;
    }

    const currentHost = enabledHosts.find((host) => host.id === hostId);
    const nextHost = currentHost ?? enabledHosts[0];
    if (!nextHost) return;

    if (hostId !== nextHost.id) setHostId(nextHost.id);
    if (!currentHost) setCwd(nextHost.defaultCwd);
  }, [enabledHosts, hostId]);

  const onHostChange = (nextHostId: string) => {
    setHostId(nextHostId);
    const nextHost = enabledHosts.find((host) => host.id === nextHostId);
    if (nextHost) setCwd(nextHost.defaultCwd);
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!selectedHost || atLiveSessionLimit) return;
    const trimmedName = name.trim();
    onCreate({
      hostId: selectedHost.id,
      cwd,
      ...(trimmedName ? { name: trimmedName } : {}),
      size: { cols: 120, rows: 32 }
    }, {
      resumeMode: resumePrevious ? "auto" : "fresh"
    });
    setName("");
  };

  const limitMessage = maxLiveSessionsMessage(maxLiveSessions);

  return (
    <form className="session-form" onSubmit={submit} aria-label="Start an AI terminal session">
      <div className="session-form-status">
        <span className={atLiveSessionLimit ? "live-count at-limit" : "live-count"}>
          Live sessions: {liveSessionCount} / {maxLiveSessions}
        </span>
        {atLiveSessionLimit ? <span id="session-limit-message">{limitMessage}</span> : null}
      </div>
      <div className="session-form-fields">
        <label>
          Host/Target
          <select
            value={selectedHost?.id ?? ""}
            onChange={(event) => onHostChange(event.target.value)}
            disabled={atLiveSessionLimit || enabledHosts.length === 0}
            aria-describedby={selectedHost ? "selected-host-summary" : undefined}
          >
            {enabledHosts.map((host) => (
              <option key={host.id} value={host.id}>{host.label} ({host.adapter === "local-tmux-codex" ? "local project" : host.adapter})</option>
            ))}
          </select>
        </label>
        <label>
          CWD
          <input
            value={cwd}
            onChange={(event) => setCwd(event.target.value)}
            disabled={atLiveSessionLimit || !selectedHost}
            placeholder={selectedHost?.defaultCwd ?? (selectedIsLocal ? "/Users/you/Projects/MyProject" : "/home/opc/projects")}
            aria-label="Working directory"
          />
        </label>
        <label>
          Name
          <input
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="stable-session-name"
            disabled={atLiveSessionLimit || !selectedHost}
            aria-label="Optional session name"
          />
        </label>
        {!selectedIsClaude ? <label className="checkbox-label resume-toggle">
          <input
            type="checkbox"
            checked={resumePrevious}
            onChange={(event) => setResumePrevious(event.target.checked)}
            disabled={atLiveSessionLimit || !selectedHost}
          />
          Resume previous Codex conversation if available
        </label> : null}
        <button type="submit" disabled={startDisabled} aria-describedby={atLiveSessionLimit ? "session-limit-message" : undefined}>
          Start session
        </button>
      </div>
      {disabled && socketMessage ? (
        <div className="inline-notice" role="status">{socketMessage}</div>
      ) : null}
      <div className="resume-indicator" aria-live="polite">
        {selectedIsClaude
          ? "Claude Code sessions run in tmux. Codex resume memory and telemetry are unavailable for this session type."
          : trimmedName
          ? matchingResume
            ? (
                <>
                  {matchingResume.strategy === "last-in-cwd"
                    ? <>Resume available via <code>{matchingResume.displayResumeCommand ?? "codex resume --last"}</code></>
                    : <>{matchingResume.source === "external-import" || matchingResume.source === "manual-ui" || matchingResume.source === "manual-cli" ? "External resume ID available" : "Resume available"} for <code>{trimmedName}</code>{matchingResume.resumeArgPreview ? <> · <code>{matchingResume.resumeArgPreview}</code></> : null}</>}
                  {showLastInCwdCaution ? <span>Resume uses the latest Codex session in this remote CWD.</span> : null}
                </>
              )
            : (
                <>
                  No resume memory for <code>{trimmedName}</code>
                  {differentNameResumeNames.length > 0 ? (
                    <span>
                      Resume memory exists for this target/CWD with session name: <code>{differentNameResumeNames.join(", ")}</code>. Use that exact name to resume, or start fresh.
                    </span>
                  ) : null}
                </>
              )
          : "Name the session to enable resume memory."}
        {!resumePrevious ? <span>Start fresh selected.</span> : null}
      </div>
      {selectedHost ? (
        <div id="selected-host-summary" className="host-summary">
          {selectedHost.connectionSummary ? <span>{selectedHost.connectionSummary}</span> : null}
          {selectedIsLocal
            ? <span>CWD is an allowlisted local macOS path such as <code>/Users/you/Projects/MyProject</code>.</span>
            : <span>CWD is a remote Linux path such as <code>/home/opc</code> or <code>/home/opc/projects</code>.</span>}
          <span>Default: <code>{selectedHost.defaultCwd}</code></span>
          <span>Allowed: <code>{selectedHost.allowedCwds.join(", ")}</code></span>
        </div>
      ) : (
        <div className="host-summary">No enabled hosts are available.</div>
      )}
      {preflightFailure ? (
        <PreflightFailurePanel
          failure={preflightFailure}
          selectedHost={selectedHost}
          cwd={cwd}
          {...(matchingResume?.strategy === "session-id" && matchingResume.resumeArgPreview ? { resumePreview: matchingResume.resumeArgPreview } : {})}
          startAnywayDisabled={atLiveSessionLimit}
          onDismiss={onDismissPreflight}
          onStartAnyway={onStartAnyway}
        />
      ) : null}
    </form>
  );
}

function PreflightFailurePanel({
  failure,
  selectedHost,
  cwd,
  resumePreview,
  startAnywayDisabled,
  onDismiss,
  onStartAnyway
}: {
  failure: PreflightFailure;
  selectedHost: HostSummary | undefined;
  cwd: string;
  resumePreview?: string;
  startAnywayDisabled: boolean;
  onDismiss(): void;
  onStartAnyway(): void;
}) {
  const failedChecks = failure.result.checks.filter((check) => check.status === "fail");
  const primaryMessage = preflightPrimaryMessage(failedChecks[0], failure.message);
  const commands = preflightCommands(failedChecks, selectedHost, cwd, resumePreview);
  const hasLocalBlockingPrerequisite = failedChecks.some((check) => check.category === "local-tmux-missing" || check.category === "local-pty-unavailable");

  return (
    <section className="preflight-panel" aria-live="polite" aria-label="Session preflight failed">
      <div className="preflight-header">
        <div>
          <strong>{primaryMessage}</strong>
          <p>
            Host <code>{failure.result.hostId}</code>, cwd <code>{failure.result.cwd}</code>
          </p>
        </div>
        <button type="button" onClick={onDismiss}>Dismiss</button>
      </div>

      {failedChecks.length > 0 ? (
        <div className="preflight-checks">
          {failedChecks.map((check) => (
            <div key={`${check.name}-${check.category}`} className="preflight-check">
              <span>{check.name}</span>
              <code>{check.category}</code>
              <p>{preflightPrimaryMessage(check, check.message)}</p>
              <p>{check.remediation}</p>
            </div>
          ))}
        </div>
      ) : null}

      {commands.length > 0 ? (
        <div className="preflight-commands">
          {commands.map((command) => (
            <CopyCommand key={command.label} label={command.label} command={command.command} />
          ))}
        </div>
      ) : null}

      {failedChecks.some((check) => check.category === "remote-codex-missing") ? (
        <p className="preflight-note">
          Codex must be installed and authenticated on the remote host. Promptopus does not store OpenAI credentials.
        </p>
      ) : null}

      <div className="preflight-actions">
        <span>
          {hasLocalBlockingPrerequisite
            ? "Local project sessions cannot start until the missing Mac prerequisite is fixed."
            : "Owner override: starting anyway may open a terminal that exits immediately with the same error."}
        </span>
        <button type="button" className="danger" onClick={onStartAnyway} disabled={startAnywayDisabled || hasLocalBlockingPrerequisite}>Start anyway</button>
      </div>
    </section>
  );
}

function CopyCommand({ label, command }: { label: string; command: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    await navigator.clipboard.writeText(command);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1200);
  };

  return (
    <div className="copy-command">
      <div>
        <span>{label}</span>
        <code>{command}</code>
      </div>
      <button type="button" onClick={copy}>{copied ? "Copied" : "Copy"}</button>
    </div>
  );
}

function preflightPrimaryMessage(check: HostDiagnosticCheck | undefined, fallback: string): string {
  if (check?.category === "local-tmux-missing") {
    return "Local tmux is not installed or not on PATH. Run brew install tmux, then restart Promptopus.";
  }
  if (check?.category === "local-codex-missing") {
    return "Codex CLI is not installed or not on PATH for Promptopus on this Mac.";
  }
  if (check?.category === "local-cwd-missing" || check?.category === "local-cwd-not-directory" || check?.category === "local-cwd-not-allowlisted") {
    return "The selected local project CWD is missing, not a directory, or not allowlisted.";
  }
  if (check?.category === "local-pty-unavailable") {
    return "node-pty is not available, so local interactive sessions cannot start.";
  }
  if (check?.category === "remote-tmux-missing") {
    return "SSH connected, but tmux is not installed or not on PATH on the remote host.";
  }
  if (check?.category === "remote-codex-missing") {
    return "SSH connected, but Codex CLI is not installed or not on PATH on the remote host.";
  }
  if (check?.category === "remote-cwd-missing") {
    return "The CWD must be a remote Linux path such as /home/opc or /home/opc/projects, not a Mac path like /Users/name/Projects.";
  }
  return fallback;
}

function preflightCommands(checks: HostDiagnosticCheck[], selectedHost: HostSummary | undefined, cwd: string, resumePreview: string | undefined): Array<{ label: string; command: string }> {
  const categories = new Set(checks.map((check) => check.category));
  const commands: Array<{ label: string; command: string }> = [];
  const isLocal = selectedHost?.adapter === "local-tmux-codex";
  if (isLocal) {
    commands.push(
      { label: "Install local tmux", command: "brew install tmux" },
      { label: "Open local project", command: `cd ${quoteForShell(cwd)}` },
      { label: "Check local tmux", command: "command -v tmux && tmux -V" },
      { label: "Check local Codex", command: "command -v codex && codex --version" },
      { label: "Show shell PATH", command: 'echo "$PATH"\nwhich codex\nwhich tmux' },
      { label: "Run doctor", command: "npm run doctor" },
      { label: "Start Codex manually", command: `cd ${quoteForShell(cwd)}\ncodex` }
    );
    if (resumePreview) {
      commands.push({ label: "Resume manually", command: `cd ${quoteForShell(cwd)}\ncodex resume <session-id>` });
    }
  }
  if (categories.has("remote-tmux-missing")) {
    commands.push(
      { label: "Install tmux with dnf", command: "sudo dnf install -y tmux" },
      { label: "Install tmux with yum", command: "sudo yum install -y tmux" },
      { label: "Install tmux with apt", command: "sudo apt update && sudo apt install -y tmux" }
    );
  }
  if (categories.has("remote-codex-missing")) {
    commands.push(
      { label: "Check Codex CLI", command: "command -v codex && codex --version" },
      { label: "Install Codex CLI", command: "curl -fsSL https://chatgpt.com/codex/install.sh | sh" }
    );
  }
  return commands;
}

function quoteForShell(value: string): string {
  return `"${value.replace(/(["\\$`])/g, "\\$1")}"`;
}
