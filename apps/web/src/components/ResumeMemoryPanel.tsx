import { FormEvent, useEffect, useMemo, useState } from "react";
import type { CodexResumeMemory, HostSummary } from "@promptopus/shared/protocol";
import { importResumeMemory } from "../api/client.js";

interface Props {
  token: string;
  hosts: HostSummary[];
  resumeMemory: CodexResumeMemory[];
  onForgetResume(input: { hostId: string; cwd: string; sessionName: string }): void;
  onClearNotCaptured(): void;
  onImported(): void;
}

export function ResumeMemoryPanel({ token, hosts, resumeMemory, onForgetResume, onClearNotCaptured, onImported }: Props) {
  const hostById = new Map(hosts.map((host) => [host.id, host]));
  const availableMemory = resumeMemory.filter((memory) => memory.status === "available");
  const notCapturedMemory = resumeMemory.filter((memory) => memory.status === "not-captured");
  const enabledHosts = useMemo(() => hosts.filter((host) => host.enabled), [hosts]);
  const [hostId, setHostId] = useState("");
  const selectedHost = enabledHosts.find((host) => host.id === hostId) ?? enabledHosts[0];
  const [cwd, setCwd] = useState("");
  const [sessionName, setSessionName] = useState("");
  const [resumeInput, setResumeInput] = useState("");
  const [note, setNote] = useState("");
  const [overwrite, setOverwrite] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const selectedIsLocal = selectedHost?.adapter === "local-tmux-codex";
  const trimmedSessionName = sessionName.trim();

  useEffect(() => {
    if (!selectedHost) {
      setHostId("");
      setCwd("");
      return;
    }
    if (hostId !== selectedHost.id) setHostId(selectedHost.id);
    if (!selectedHost.allowedCwds.includes(cwd)) setCwd(selectedHost.defaultCwd);
  }, [cwd, enabledHosts, hostId, selectedHost]);

  const submitImport = async (event: FormEvent) => {
    event.preventDefault();
    if (!selectedHost) return;
    setBusy(true);
    setMessage("");
    setError("");
    try {
      const memory = await importResumeMemory(token, {
        hostId: selectedHost.id,
        cwd,
        sessionName,
        pastedResumeCommand: resumeInput,
        ...(note.trim() ? { note } : {}),
        overwrite
      });
      setMessage(`External resume ID imported for ${memory.hostId} / ${memory.cwd} / ${memory.sessionName}. Next start with the same target, cwd, and name will resume this session.`);
      setResumeInput("");
      setNote("");
      setOverwrite(false);
      onImported();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  };

  const forget = (memory: CodexResumeMemory) => {
    if (!window.confirm(`Forget saved Codex resume memory for "${memory.sessionName}"?`)) return;
    onForgetResume({
      hostId: memory.hostId,
      cwd: memory.cwd,
      sessionName: memory.sessionName
    });
  };

  const clearNotCaptured = () => {
    if (notCapturedMemory.length === 0) return;
    if (!window.confirm(`Clear ${notCapturedMemory.length} not-captured resume ${notCapturedMemory.length === 1 ? "entry" : "entries"}? Available resume memory will be preserved.`)) return;
    onClearNotCaptured();
  };

  return (
    <section className="management-panel" aria-labelledby="resume-memory-heading">
      <div className="panel-heading">
        <div>
          <h2 id="resume-memory-heading">Resume Memory</h2>
          <p>Saved Codex resume strategies keyed by target, cwd, and session name.</p>
        </div>
      </div>

      <form className="management-form" onSubmit={submitImport} aria-label="Import external Codex resume ID">
        <div className="form-note">
          Use this when you already have a Codex session started outside Promptopus. Paste either the UUID or the exact command, for example: <code>codex resume 00000000-0000-0000-0000-000000000000</code>.
        </div>
        <label>
          Target
          <select value={selectedHost?.id ?? ""} onChange={(event) => {
            setHostId(event.target.value);
            const host = enabledHosts.find((candidate) => candidate.id === event.target.value);
            if (host) setCwd(host.defaultCwd);
          }} disabled={busy || enabledHosts.length === 0} required>
            {enabledHosts.map((host) => (
              <option key={host.id} value={host.id}>{host.label} ({host.adapter === "local-tmux-codex" ? "local project" : host.adapter})</option>
            ))}
          </select>
        </label>
        <label>
          {selectedIsLocal ? "Local project CWD" : "Remote CWD"}
          <input value={cwd} onChange={(event) => setCwd(event.target.value)} disabled={busy || !selectedHost} required list="resume-import-allowed-cwds" />
          <datalist id="resume-import-allowed-cwds">
            {selectedHost?.allowedCwds.map((allowed) => <option key={allowed} value={allowed} />)}
          </datalist>
        </label>
        <label>
          Session name
          <input value={sessionName} onChange={(event) => setSessionName(event.target.value)} disabled={busy} required placeholder="myproject" />
        </label>
        {selectedHost && cwd && trimmedSessionName ? (
          <div className="form-note">
            This resume ID will be used only for target <strong>{selectedHost.label}</strong>, CWD <code>{cwd}</code>, session name <code>{trimmedSessionName}</code>.
          </div>
        ) : null}
        <label>
          Codex session ID or command
          <input value={resumeInput} onChange={(event) => setResumeInput(event.target.value)} disabled={busy} required placeholder="00000000-0000-0000-0000-000000000000" />
        </label>
        <label>
          Note
          <input value={note} onChange={(event) => setNote(event.target.value)} disabled={busy} placeholder="Imported from terminal session before Promptopus" />
        </label>
        <label className="checkbox-label">
          <input type="checkbox" checked={overwrite} onChange={(event) => setOverwrite(event.target.checked)} disabled={busy} />
          Overwrite existing resume memory
        </label>
        <button type="submit" disabled={busy || !selectedHost}>Import external resume ID</button>
      </form>

      {message ? <div className="inline-notice success" role="status">{message}</div> : null}
      {error ? <div className="inline-notice error" role="alert">{error}</div> : null}

      <div className="resource-list">
        {availableMemory.length === 0 ? (
          <div className="resource-empty">No available resume memory.</div>
        ) : availableMemory.map((memory) => (
          <div className="resource-row" key={memory.id}>
            <div>
              <strong>{memory.sessionName}</strong>
              <span>{hostById.get(memory.hostId)?.label ?? memory.hostId} · {hostById.get(memory.hostId)?.adapter ?? "unknown adapter"}</span>
              <span>CWD: <code>{memory.cwd}</code></span>
              <span>
                Strategy: {memory.strategy === "last-in-cwd" ? "codex resume --last" : "session id"}
                {memory.resumeArgPreview ? <> · <code>{memory.resumeArgPreview}</code></> : null}
              </span>
              {memory.source ? <span>Source: {memory.source}</span> : null}
              {memory.note ? <span>Note: {memory.note}</span> : null}
              <span>Created: {formatMemoryTimestamp(memory.createdAt)} · Updated: {formatMemoryTimestamp(memory.updatedAt)}</span>
            </div>
            <div className="row-actions">
              <button type="button" onClick={() => copySafeSummary(memory, hostById.get(memory.hostId))}>Copy safe summary</button>
              <button type="button" className="danger" onClick={() => forget(memory)}>
                Forget resume
              </button>
            </div>
          </div>
        ))}
      </div>

      <div className="panel-subheading">
        <div>
          <h3>Not captured</h3>
          <p>Failed save attempts and startup failures that did not produce usable resume memory.</p>
        </div>
        <button type="button" className="danger" onClick={clearNotCaptured} disabled={notCapturedMemory.length === 0}>
          Clear all not-captured
        </button>
      </div>
      <div className="resource-list">
        {notCapturedMemory.length === 0 ? (
          <div className="resource-empty">No not-captured resume entries.</div>
        ) : notCapturedMemory.map((memory) => (
          <div className="resource-row muted" key={memory.id}>
            <div>
              <strong>{memory.sessionName}</strong>
              <span>{hostById.get(memory.hostId)?.label ?? memory.hostId} · {hostById.get(memory.hostId)?.adapter ?? "unknown adapter"}</span>
              <span>CWD: <code>{memory.cwd}</code></span>
              <span>Status: not captured</span>
              {memory.reason ? <span>Reason: {memory.reason}</span> : null}
              <span>Updated: {formatMemoryTimestamp(memory.updatedAt)}</span>
            </div>
            <div className="row-actions">
              <button type="button" onClick={() => copySafeSummary(memory, hostById.get(memory.hostId))}>Copy safe summary</button>
              <button type="button" className="danger" onClick={() => forget(memory)}>
                Forget entry
              </button>
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}

async function copySafeSummary(memory: CodexResumeMemory, host: HostSummary | undefined): Promise<void> {
  const summary = [
    `target: ${host?.label ?? memory.hostId}`,
    `adapter: ${host?.adapter ?? "unknown"}`,
    `cwd: ${memory.cwd}`,
    `session: ${memory.sessionName}`,
    `strategy: ${memory.strategy}`,
    `source: ${memory.source ?? "unknown"}`,
    memory.resumeArgPreview ? `resume preview: ${memory.resumeArgPreview}` : undefined
  ].filter(Boolean).join("\n");
  await navigator.clipboard.writeText(summary);
}

function formatMemoryTimestamp(value: string): string {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "unknown";
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit"
  }).format(date);
}
