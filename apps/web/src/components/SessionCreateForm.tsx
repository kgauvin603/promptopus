import { FormEvent, useEffect, useMemo, useState } from "react";
import type { HostSummary, TerminalSize } from "@codex-mux/shared/protocol";

interface Props {
  hosts: HostSummary[];
  disabled: boolean;
  onCreate(input: { hostId: string; cwd: string; name?: string; size: TerminalSize }): void;
}

export function SessionCreateForm({ hosts, disabled, onCreate }: Props) {
  const enabledHosts = useMemo(() => hosts.filter((host) => host.enabled), [hosts]);
  const [hostId, setHostId] = useState("");
  const selectedHost = enabledHosts.find((host) => host.id === hostId) ?? enabledHosts[0];
  const [cwd, setCwd] = useState("/tmp");
  const [name, setName] = useState("");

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
    if (!selectedHost) return;
    const trimmedName = name.trim();
    onCreate({
      hostId: selectedHost.id,
      cwd,
      ...(trimmedName ? { name: trimmedName } : {}),
      size: { cols: 120, rows: 32 }
    });
    setName("");
  };

  return (
    <form className="session-form" onSubmit={submit}>
      <label>
        Host
        <select value={selectedHost?.id ?? ""} onChange={(event) => onHostChange(event.target.value)} disabled={disabled || enabledHosts.length === 0}>
          {enabledHosts.map((host) => (
            <option key={host.id} value={host.id}>{host.label} ({host.adapter})</option>
          ))}
        </select>
      </label>
      <label>
        CWD
        <input value={cwd} onChange={(event) => setCwd(event.target.value)} disabled={disabled || !selectedHost} />
      </label>
      <label>
        Name
        <input value={name} onChange={(event) => setName(event.target.value)} placeholder="optional" disabled={disabled || !selectedHost} />
      </label>
      <button type="submit" disabled={disabled || !selectedHost}>Start session</button>
    </form>
  );
}
