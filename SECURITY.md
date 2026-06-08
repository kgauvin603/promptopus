# Security model

## Intended deployment

- Single-user MacBook.
- Backend bound to `127.0.0.1`.
- Browser access from the same MacBook only.
- SSH hosts are preconfigured in `~/.ssh/config`.
- Remote hosts use least-privilege Unix accounts.

## Primary assets

- SSH access to configured hosts.
- Codex credentials on local and remote hosts.
- Source code reachable through configured cwd allowlists.
- Terminal input/output data.
- Audit log metadata.

## Major risks

1. Browser compromise can drive active SSH/Codex sessions.
2. A malicious local process can connect to loopback if it knows or obtains the owner token.
3. Misconfigured host allowlists can expose sensitive directories.
4. Terminal transcripts can leak secrets.
5. Binding outside loopback turns this into a network-exposed bastion.

## Controls included

- Loopback-only default bind address.
- Non-loopback bind addresses require `CODEX_MUX_ALLOW_NON_LOOPBACK=true`.
- Owner-token guard on HTTP APIs and WebSockets.
- Browser WebSocket auth sends the owner token in an encoded subprotocol instead of the URL.
- Origin allowlist for localhost/127.0.0.1 development origins.
- Server-side host allowlist.
- Server-side cwd prefix checks.
- No browser-provided raw shell commands.
- Strict tmux session-name sanitization.
- Configured Codex commands are parsed as safe argv and must execute `codex`.
- SSH BatchMode enabled by default.
- SSH host key checking is forced on for adapter connections.
- SSH adapter uses connect and server-alive timeouts to surface sleeping or disconnected hosts.
- Explicit termination runs an allowlisted `tmux kill-session` command for the known server-side session name.
- Server-side active session and terminal input byte limits.
- Audit event hooks for session lifecycle and sensitive actions.
- Local audit and SQLite state files are chmodded to local-user-only permissions.
- Local secrets excluded by `.gitignore`.

## Controls to add before any multi-user or network exposure

- Real SSO/OIDC with CSRF protection.
- Per-user RBAC and session ownership checks.
- HTTPS termination.
- Strong Content Security Policy.
- Centralized secret management.
- Rate limits and lockouts.
- Structured audit viewer.
- Transcript encryption and redaction policy.
- Dependency scanning and regular patch cadence.
- Threat-model review for every new adapter.

## Dangerous features not enabled by default

- Broadcast input to many sessions.
- Raw command execution from the UI.
- Password-based SSH login.
- Binding to `0.0.0.0`.
- Codex app-server non-loopback WebSocket exposure.
