import type { HostSummary, SessionSummary } from "@codex-mux/shared/protocol";

export async function fetchHosts(token: string): Promise<HostSummary[]> {
  const response = await fetch("/api/hosts", {
    headers: { Authorization: `Bearer ${token}` }
  });
  if (!response.ok) throw new Error(`Failed to fetch hosts: ${response.status}`);
  const body = (await response.json()) as { hosts: HostSummary[] };
  return body.hosts;
}

export async function fetchSessions(token: string): Promise<SessionSummary[]> {
  const response = await fetch("/api/sessions", {
    headers: { Authorization: `Bearer ${token}` }
  });
  if (!response.ok) throw new Error(`Failed to fetch sessions: ${response.status}`);
  const body = (await response.json()) as { sessions: SessionSummary[] };
  return body.sessions;
}
