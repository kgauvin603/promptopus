import { FormEvent, useEffect, useMemo, useRef, useState } from "react";
import type { AdapterKind, HostDiagnosticCheck, HostDiagnosticResult, HostSummary, LocalProjectSummary, SshKeySummary } from "@promptopus/shared/protocol";
import { deleteHost, saveHost, testHost, type HostFormPayload } from "../api/client.js";

interface Props {
  token: string;
  hosts: HostSummary[];
  sshKeys: SshKeySummary[];
  localProjects: LocalProjectSummary[];
  setupLoading: boolean;
  setupError: string | null;
  onChanged(): void;
}

type HostMode = "structured" | "alias" | "local" | "mock";
type Agent = "codex" | "claude";

interface FormState {
  existingId: string;
  id: string;
  label: string;
  mode: HostMode;
  agent: Agent;
  enabled: boolean;
  sshAlias: string;
  sshHost: string;
  sshPort: string;
  sshUser: string;
  identityKeyId: string;
  defaultCwd: string;
  allowedCwds: string;
  codexCommand: string;
  tmuxPrefix: string;
}

interface DiagnosticViewState {
  host: HostSummary;
  result: HostDiagnosticResult;
}

const emptyForm: FormState = {
  existingId: "",
  id: "",
  label: "",
  mode: "structured",
  agent: "codex",
  enabled: true,
  sshAlias: "",
  sshHost: "",
  sshPort: "22",
  sshUser: "",
  identityKeyId: "",
  defaultCwd: "/home/opc",
  allowedCwds: "/home/opc\n/home/opc/projects",
  codexCommand: "codex",
  tmuxPrefix: "codex-mux"
};

export function SavedHostsPanel({ token, hosts, sshKeys, localProjects, setupLoading, setupError, onChanged }: Props) {
  const [form, setForm] = useState<FormState>(emptyForm);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [diagnostics, setDiagnostics] = useState<DiagnosticViewState | null>(null);
  const idInputRef = useRef<HTMLInputElement>(null);
  const enabledKeys = useMemo(() => sshKeys.filter((key) => key.enabled), [sshKeys]);

  useEffect(() => {
    if (!form.identityKeyId && enabledKeys[0]) {
      setForm((current) => ({ ...current, identityKeyId: enabledKeys[0]?.id ?? "" }));
    }
  }, [enabledKeys, form.identityKeyId]);

  const setField = <K extends keyof FormState>(key: K, value: FormState[K]) => {
    setForm((current) => ({ ...current, [key]: value }));
  };

  const edit = (host: HostSummary) => {
    setDiagnostics(null);
    setMessage("");
    setError("");
    setForm({
      existingId: host.id,
      id: host.id,
      label: host.label,
      mode: host.sshMode === "mock" ? "mock" : host.sshMode === "local" ? "local" : host.sshMode === "alias" ? "alias" : "structured",
      agent: host.adapter === "local-tmux-claude" || host.adapter === "ssh-tmux-claude" ? "claude" : "codex",
      enabled: host.enabled,
      sshAlias: host.sshAlias ?? "",
      sshHost: host.ssh?.host ?? "",
      sshPort: String(host.ssh?.port ?? 22),
      sshUser: host.ssh?.user ?? "",
      identityKeyId: host.ssh?.identityKeyId ?? enabledKeys[0]?.id ?? "",
      defaultCwd: host.defaultCwd,
      allowedCwds: host.allowedCwds.join("\n"),
      codexCommand: host.codexCommand ?? "codex",
      tmuxPrefix: host.tmuxPrefix ?? "codex-mux"
    });
  };

  const reset = () => {
    setDiagnostics(null);
    setMessage("");
    setError("");
    setForm({ ...emptyForm, identityKeyId: enabledKeys[0]?.id ?? "" });
  };

  const startNewHost = () => {
    reset();
    setMessage("New host form ready. Choose Local Mac project or an SSH connection, then enter its details.");
    requestAnimationFrame(() => {
      idInputRef.current?.focus();
    });
  };

  const useLocalProject = async (project: LocalProjectSummary) => {
    setDiagnostics(null);
    setMessage("");
    setError("");
    const existing = hosts.find((host) =>
      host.adapter === "local-tmux-codex" &&
      (host.defaultCwd === project.absolutePath || host.allowedCwds.includes(project.absolutePath))
    );
    if (existing) {
      edit(existing);
      setMessage(`Loaded existing local project target ${existing.label}.`);
      return;
    }

    const nextForm: FormState = {
      ...form,
      existingId: "",
      id: safeHostId(project.name),
      label: `${project.name} local`,
      mode: "local",
      agent: form.agent,
      enabled: true,
      sshAlias: "",
      sshHost: "",
      sshPort: "22",
      sshUser: "",
      identityKeyId: "",
      defaultCwd: project.absolutePath,
      allowedCwds: project.absolutePath,
      codexCommand: form.codexCommand || "codex",
      tmuxPrefix: "codex-mux-local"
    };
    setForm(nextForm);
    setBusy(true);
    try {
      const saved = await saveHost(token, buildPayload(nextForm));
      setMessage(`Added ${saved.label}. It is now available in Start session.`);
      setForm((current) => ({ ...current, existingId: saved.id, id: saved.id, label: saved.label }));
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError("");
    setMessage("");
    setDiagnostics(null);
    try {
      const payload = buildPayload(form);
      const saved = await saveHost(token, payload, form.existingId || undefined);
      setMessage(`Saved ${saved.label}.`);
      onChanged();
      setForm((current) => ({ ...current, existingId: saved.id, id: saved.id }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const remove = async (host: HostSummary) => {
    if (!window.confirm(`Delete saved host "${host.label}"?`)) return;
    setBusy(true);
    setError("");
    setMessage("");
    setDiagnostics(null);
    try {
      await deleteHost(token, host.id);
      setMessage(`Deleted ${host.label}.`);
      if (form.existingId === host.id) reset();
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const test = async (host: HostSummary) => {
    setBusy(true);
    setError("");
    setMessage("");
    setDiagnostics(null);
    try {
      const result = await testHost(token, host.id, host.defaultCwd);
      setDiagnostics({ host, result });
      const networkTimeout = result.checks.find((check) => check.category === "network-timeout" && check.status === "fail");
      if (networkTimeout) setError(networkTimeout.message);
      else if (!result.ok) setError(result.checks.find((check) => check.status === "fail")?.message ?? `Host test completed with failures for ${host.label}.`);
      else setMessage(result.ok ? `Host test passed for ${host.label}.` : `Host test completed with failures for ${host.label}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const copyCommand = async (command: string) => {
    try {
      await navigator.clipboard.writeText(command);
      setMessage("Copied diagnostic command.");
    } catch {
      setError("Copy failed; clipboard permission was not available.");
    }
  };

  const manualCommands = diagnostics ? manualDiagnosticCommands(diagnostics.host, sshKeys, diagnostics.result) : [];

  return (
    <section className="management-panel" aria-labelledby="saved-hosts-heading">
      <div className="panel-heading">
        <div>
          <h2 id="saved-hosts-heading">Saved Hosts</h2>
          <p>Create SSH hosts or local Mac project targets once, then launch sessions by target ID.</p>
        </div>
        <button type="button" onClick={startNewHost}>New host</button>
      </div>

      <div className="resource-list">
        {setupLoading ? <div className="resource-empty">Loading saved hosts through REST...</div> : null}
        {setupError ? <div className="inline-notice error" role="alert">{setupError}</div> : null}
        {hosts.map((host) => (
          <div className="resource-row" key={host.id}>
            <div>
              <strong>{host.label}</strong>
              <span><code>{host.id}</code> · {host.adapter} · {host.enabled ? "Enabled" : "Disabled"}</span>
              <span>{host.connectionSummary ?? host.sshMode}</span>
              <span>Default cwd: {host.defaultCwd}</span>
            </div>
            <div className="row-actions">
              <button type="button" onClick={() => edit(host)}>Edit</button>
              <button type="button" onClick={() => test(host)} disabled={busy || !host.enabled}>Test</button>
              <button type="button" className="danger" onClick={() => remove(host)} disabled={busy}>Delete</button>
            </div>
          </div>
        ))}
      </div>

      <form className="management-form" onSubmit={submit}>
        <label>
          ID
          <input ref={idInputRef} value={form.id} onChange={(event) => setField("id", event.target.value)} required disabled={Boolean(form.existingId)} placeholder="oci-codex-host" />
        </label>
        <label>
          Label
          <input value={form.label} onChange={(event) => setField("label", event.target.value)} required placeholder="OCI Codex Host" />
        </label>
        <label>
          Mode
          <select value={form.mode} onChange={(event) => setField("mode", event.target.value as HostMode)}>
            <option value="structured">Host/IP with saved key</option>
            <option value="alias">SSH config alias</option>
            <option value="local">Local Mac project</option>
            {form.mode === "mock" ? <option value="mock">Mock</option> : null}
          </select>
        </label>
        <label>
          Assistant
          <select value={form.agent} onChange={(event) => setField("agent", event.target.value as Agent)} disabled={form.mode === "mock"}>
            <option value="codex">Codex</option>
            <option value="claude">Claude Code</option>
          </select>
        </label>
        <label className="checkbox-label">
          <input type="checkbox" checked={form.enabled} onChange={(event) => setField("enabled", event.target.checked)} />
          Enabled
        </label>

        {form.mode === "structured" ? (
          <>
            <label>
              Hostname or IP
              <input value={form.sshHost} onChange={(event) => setField("sshHost", event.target.value)} required placeholder="203.0.113.10" />
            </label>
            <label>
              Port
              <input value={form.sshPort} onChange={(event) => setField("sshPort", event.target.value)} required inputMode="numeric" />
            </label>
            <label>
              Username
              <input value={form.sshUser} onChange={(event) => setField("sshUser", event.target.value)} required placeholder="opc" />
            </label>
            <label>
              SSH key
              <select value={form.identityKeyId} onChange={(event) => setField("identityKeyId", event.target.value)} required>
                <option value="" disabled>Select imported key</option>
                {enabledKeys.map((key) => (
                  <option key={key.id} value={key.id}>{key.label} ({key.id})</option>
                ))}
              </select>
            </label>
          </>
        ) : null}

        {form.mode === "alias" ? (
          <label>
            SSH alias
            <input value={form.sshAlias} onChange={(event) => setField("sshAlias", event.target.value)} required placeholder="oci-codex-1" />
          </label>
        ) : null}

        {form.mode === "local" ? (
          <div className="form-note">
            Local Mac project sessions run {form.agent === "claude" ? "Claude Code" : "Codex"} directly on this MacBook. No SSH key is required. Only allowlist project directories you trust.
          </div>
        ) : null}

        <label>
          Default cwd
          <input value={form.defaultCwd} onChange={(event) => setField("defaultCwd", event.target.value)} required placeholder={form.mode === "local" ? "/Users/you/Projects/MyProject" : "/home/opc"} />
        </label>
        <label>
          Allowed cwd list
          <textarea value={form.allowedCwds} onChange={(event) => setField("allowedCwds", event.target.value)} required rows={3} />
        </label>
        <label>
          {form.agent === "claude" ? "Claude Code command" : "Codex command"}
          <input value={form.codexCommand} onChange={(event) => setField("codexCommand", event.target.value)} required placeholder={form.agent === "claude" ? "claude" : "codex"} />
        </label>
        <label>
          tmux prefix
          <input value={form.tmuxPrefix} onChange={(event) => setField("tmuxPrefix", event.target.value)} placeholder="codex-mux" />
        </label>
        <button type="submit" disabled={busy}>{form.existingId ? "Save host" : "Create host"}</button>
      </form>

      {localProjects.length > 0 ? (
        <div className="resource-list" aria-label="Discovered local projects">
          <strong>Discovered local projects</strong>
          {localProjects.map((project) => (
            <div className="resource-row" key={project.absolutePath}>
              <div>
                <span>{project.name}</span>
                <span><code>{project.absolutePath}</code></span>
                <span>{project.allowlisted ? "Already allowlisted" : "Available to add"}</span>
              </div>
              <button type="button" onClick={() => void useLocalProject(project)} disabled={busy}>
                {project.allowlisted ? "Edit target" : "Use project"}
              </button>
            </div>
          ))}
        </div>
      ) : null}

      {message ? <div className="inline-notice success" role="status">{message}</div> : null}
      {error ? <div className="inline-notice error" role="alert">{error}</div> : null}
      {diagnostics ? (
        <div className="diagnostics-output" aria-label="Host diagnostics">
          {diagnostics.result.checks.map((check) => <DiagnosticCheckRow check={check} key={check.name} />)}
          {manualCommands.length > 0 ? (
            <div className="manual-diagnostics" aria-label="Manual diagnostic commands">
              <strong>Manual commands</strong>
              {manualCommands.map((item) => (
                <div className="manual-command" key={item.label}>
                  <span>{item.label}</span>
                  <code>{item.command}</code>
                  <button type="button" onClick={() => void copyCommand(item.command)}>Copy</button>
                </div>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

function DiagnosticCheckRow({ check }: { check: HostDiagnosticCheck }) {
  return (
    <div className={`diagnostic-row ${check.status}`}>
      <div className="diagnostic-row-heading">
        <span className={`diagnostic-status ${check.status}`}>{check.status.toUpperCase()}</span>
        <strong>{check.name}</strong>
        <span>{check.category}</span>
      </div>
      <p>{check.message}</p>
      {check.status !== "pass" ? <p><span>Remediation:</span> {check.remediation}</p> : null}
    </div>
  );
}

function manualDiagnosticCommands(host: HostSummary, keys: SshKeySummary[], result: HostDiagnosticResult): Array<{ label: string; command: string }> {
  const commands: Array<{ label: string; command: string }> = [];
  if (host.ssh) {
    const key = keys.find((candidate) => candidate.id === host.ssh?.identityKeyId);
    const keyLabel = key ? `${key.label} (${key.id})` : host.ssh.identityKeyId;
    const sshCommand = [
      "ssh",
      "-vvv",
      "-o",
      "ConnectTimeout=10",
      "-o",
      "IdentitiesOnly=yes",
      "-i",
      `<${keyLabel}>`,
      ...(host.ssh.port === 22 ? [] : ["-p", String(host.ssh.port)]),
      `${host.ssh.user}@${host.ssh.host}`
    ].join(" ");
    commands.push(
      { label: "TCP reachability", command: `nc -vz -G 8 ${host.ssh.host} ${host.ssh.port}` },
      { label: "SSH verbose", command: sshCommand }
    );
  } else if (host.sshAlias) {
    commands.push({ label: "SSH verbose", command: `ssh -vvv -o ConnectTimeout=10 ${host.sshAlias}` });
  }

  const failedCategories = new Set(result.checks.filter((check) => check.status === "fail").map((check) => check.category));
  if (failedCategories.has("remote-tmux-missing")) {
    commands.push(
      { label: "Install tmux with dnf", command: "sudo dnf install -y tmux" },
      { label: "Install tmux with yum", command: "sudo yum install -y tmux" },
      { label: "Install tmux with apt", command: "sudo apt update && sudo apt install -y tmux" }
    );
  }
  if (failedCategories.has("remote-codex-missing")) {
    commands.push(
      { label: "Check Codex CLI", command: "command -v codex && codex --version" },
      { label: "Install Codex CLI", command: "curl -fsSL https://chatgpt.com/codex/install.sh | sh" }
    );
  }
  return commands;
}

function buildPayload(form: FormState): HostFormPayload {
  const adapter: AdapterKind = form.mode === "mock"
    ? "mock"
    : form.mode === "local"
      ? form.agent === "claude" ? "local-tmux-claude" : "local-tmux-codex"
      : form.agent === "claude" ? "ssh-tmux-claude" : "ssh-tmux-codex";
  const base: HostFormPayload = {
    id: form.id.trim(),
    label: form.label.trim(),
    adapter,
    enabled: form.enabled,
    defaultCwd: form.defaultCwd.trim(),
    allowedCwds: form.allowedCwds.split(/\r?\n|,/).map((cwd) => cwd.trim()).filter(Boolean),
    codexCommand: form.codexCommand.trim() || (form.agent === "claude" ? "claude" : "codex"),
    ...(form.tmuxPrefix.trim() ? { tmuxPrefix: form.tmuxPrefix.trim() } : {})
  };
  if (form.mode === "structured") {
    return {
      ...base,
      ssh: {
        host: form.sshHost.trim(),
        port: Number(form.sshPort),
        user: form.sshUser.trim(),
        identityKeyId: form.identityKeyId
      }
    };
  }
  if (form.mode === "alias") {
    return {
      ...base,
      sshAlias: form.sshAlias.trim()
    };
  }
  return base;
}

function safeHostId(input: string): string {
  const cleaned = input.toLowerCase().replace(/[^a-z0-9_.-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48);
  if (!cleaned) return "local-project";
  return cleaned.endsWith("-local") ? cleaned : `${cleaned}-local`;
}
