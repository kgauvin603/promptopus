import { FormEvent, useEffect, useState } from "react";
import type { SshKeySummary } from "@codex-mux/shared/protocol";
import { deleteSshKey, fetchSshKeys, importSshKey } from "../api/client.js";

interface Props {
  token: string;
  refreshKey: number;
  onChanged(): void;
}

export function SshKeysPanel({ token, refreshKey, onChanged }: Props) {
  const [keys, setKeys] = useState<SshKeySummary[]>([]);
  const [label, setLabel] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    let cancelled = false;
    fetchSshKeys(token)
      .then((next) => {
        if (!cancelled) setKeys(next);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      cancelled = true;
    };
  }, [token, refreshKey]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!file) return;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      const privateKey = await file.text();
      const key = await importSshKey(token, { label, privateKey, filename: file.name });
      setMessage(`Imported ${key.label} as ${key.id}.`);
      setLabel("");
      setFile(null);
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const remove = async (key: SshKeySummary) => {
    if (!window.confirm(`Delete SSH key "${key.label}"?`)) return;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      await deleteSshKey(token, key.id);
      setMessage(`Deleted ${key.label}.`);
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="management-panel" aria-labelledby="ssh-keys-heading">
      <div className="panel-heading">
        <div>
          <h2 id="ssh-keys-heading">SSH Keys</h2>
          <p>Managed private keys are saved locally and associated with saved hosts.</p>
        </div>
      </div>

      <form className="management-form compact" onSubmit={submit}>
        <label>
          Label
          <input value={label} onChange={(event) => setLabel(event.target.value)} required placeholder="OCI key 2026-01-02" />
        </label>
        <label>
          Private key file
          <input
            type="file"
            onChange={(event) => setFile(event.target.files?.[0] ?? null)}
            required
            aria-label="SSH private key file"
          />
        </label>
        <button type="submit" disabled={busy || !file || label.trim().length === 0}>Import key</button>
      </form>

      {message ? <div className="inline-notice success" role="status">{message}</div> : null}
      {error ? <div className="inline-notice error" role="alert">{error}</div> : null}

      <div className="resource-list">
        {keys.length === 0 ? (
          <div className="resource-empty">No SSH keys imported.</div>
        ) : keys.map((key) => (
          <div className="resource-row" key={key.id}>
            <div>
              <strong>{key.label}</strong>
              <span><code>{key.id}</code></span>
              <span>Fingerprint: {key.fingerprint ?? "not available"}</span>
              <span>{key.enabled ? "Enabled" : "Disabled"} · {key.managed ? "Managed" : "External"}</span>
            </div>
            <button type="button" className="danger" onClick={() => remove(key)} disabled={busy || !key.managed}>
              Delete
            </button>
          </div>
        ))}
      </div>
    </section>
  );
}
