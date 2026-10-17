import type { CodexResumeMemory, HostDiagnosticResult, HostSummary, LocalProjectSummary, SessionSummary, SshKeySummary } from "@promptopus/shared/protocol";

export class RestApiError extends Error {
  constructor(
    message: string,
    readonly status?: number
  ) {
    super(message);
    this.name = "RestApiError";
    Object.setPrototypeOf(this, RestApiError.prototype);
  }
}

export interface HostFormPayload {
  id: string;
  label: string;
  adapter: "mock" | "ssh-tmux-codex" | "local-tmux-codex" | "ssh-tmux-claude" | "local-tmux-claude" | "local-pty" | "codex-app-server";
  enabled: boolean;
  defaultCwd: string;
  allowedCwds: string[];
  codexCommand: string;
  tmuxPrefix?: string;
  sshAlias?: string;
  ssh?: {
    host: string;
    port: number;
    user: string;
    identityKeyId: string;
  };
}

export async function fetchLocalProjects(token: string): Promise<LocalProjectSummary[]> {
  const response = await fetch("/api/local-projects", {
    headers: { Authorization: `Bearer ${token}` }
  });
  if (!response.ok) throw await apiError(response, "Failed to fetch local projects");
  const body = (await response.json()) as { projects: LocalProjectSummary[] };
  return body.projects;
}

export async function fetchHosts(token: string): Promise<HostSummary[]> {
  const response = await fetch("/api/hosts", {
    headers: { Authorization: `Bearer ${token}` }
  });
  if (!response.ok) throw await apiError(response, "Failed to fetch hosts");
  const body = (await response.json()) as { hosts: HostSummary[] };
  return body.hosts;
}

export async function fetchSessions(token: string): Promise<SessionSummary[]> {
  const response = await fetch("/api/sessions", {
    headers: { Authorization: `Bearer ${token}` }
  });
  if (!response.ok) throw await apiError(response, "Failed to fetch sessions");
  const body = (await response.json()) as { sessions: SessionSummary[] };
  return body.sessions;
}

export async function fetchResumeMemory(token: string): Promise<CodexResumeMemory[]> {
  const response = await fetch("/api/resume-memory", {
    headers: { Authorization: `Bearer ${token}` }
  });
  if (!response.ok) throw await apiError(response, "Failed to fetch resume memory");
  const body = (await response.json()) as { memory: CodexResumeMemory[] };
  return body.memory;
}

export async function importResumeMemory(token: string, input: {
  hostId: string;
  cwd: string;
  sessionName: string;
  sessionId?: string;
  pastedResumeCommand?: string;
  note?: string;
  overwrite?: boolean;
}): Promise<CodexResumeMemory> {
  const response = await fetch("/api/resume-memory/import", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify(input)
  });
  const body = (await response.json()) as { memory?: CodexResumeMemory; error?: string };
  if (!response.ok || !body.memory) throw new Error(body.error ?? `Failed to import resume memory: ${response.status}`);
  return body.memory;
}

export async function fetchSshKeys(token: string): Promise<SshKeySummary[]> {
  const response = await fetch("/api/ssh-keys", {
    headers: { Authorization: `Bearer ${token}` }
  });
  if (!response.ok) throw await apiError(response, "Failed to fetch SSH keys");
  const body = (await response.json()) as { keys: SshKeySummary[] };
  return body.keys;
}

export async function importSshKey(token: string, input: { label: string; privateKey: string; filename?: string }): Promise<SshKeySummary> {
  const response = await fetch("/api/ssh-keys/import", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify(input)
  });
  const body = (await response.json()) as { key?: SshKeySummary; error?: string };
  if (!response.ok || !body.key) throw new Error(body.error ?? `Failed to import SSH key: ${response.status}`);
  return body.key;
}

export async function deleteSshKey(token: string, keyId: string): Promise<void> {
  const response = await fetch(`/api/ssh-keys/${encodeURIComponent(keyId)}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${token}` }
  });
  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error ?? `Failed to delete SSH key: ${response.status}`);
  }
}

export async function saveHost(token: string, host: HostFormPayload, existingId?: string): Promise<HostSummary> {
  const response = await fetch(existingId ? `/api/hosts/${encodeURIComponent(existingId)}` : "/api/hosts", {
    method: existingId ? "PATCH" : "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify(host)
  });
  const body = (await response.json()) as { host?: HostSummary; error?: string };
  if (!response.ok || !body.host) throw new Error(body.error ?? `Failed to save host: ${response.status}`);
  return body.host;
}

export async function deleteHost(token: string, hostId: string): Promise<void> {
  const response = await fetch(`/api/hosts/${encodeURIComponent(hostId)}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${token}` }
  });
  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error ?? `Failed to delete host: ${response.status}`);
  }
}

export async function testHost(token: string, hostId: string, cwd?: string): Promise<HostDiagnosticResult> {
  const response = await fetch(`/api/hosts/${encodeURIComponent(hostId)}/test`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify(cwd ? { cwd } : {})
  });
  const body = (await response.json()) as Partial<HostDiagnosticResult> & { error?: string };
  if (!body.hostId || !body.adapter || !body.cwd || !Array.isArray(body.checks) || typeof body.ok !== "boolean") {
    if (body.error) throw new Error(body.error);
    throw new Error("Host diagnostic response was incomplete");
  }
  return {
    ok: body.ok,
    hostId: body.hostId,
    adapter: body.adapter,
    cwd: body.cwd,
    checks: body.checks
  };
}

async function apiError(response: Response, fallback: string): Promise<RestApiError> {
  const body = (await response.json().catch(() => ({}))) as { error?: string };
  return new RestApiError(body.error ?? `${fallback}: ${response.status}`, response.status);
}
