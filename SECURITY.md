# Security model

## Intended deployment

- Single-user MacBook.
- Backend bound to `127.0.0.1`.
- Browser access from the same MacBook only.
- Optional per-user macOS LaunchAgent, running as the owner without `sudo`.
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
- `CODEX_MUX_HOST=0.0.0.0` is refused unless the override is explicitly set.
- LaunchAgent installation forces `CODEX_MUX_HOST=127.0.0.1` and `CODEX_MUX_ALLOW_NON_LOOPBACK=false`.
- Owner-token guard on HTTP APIs and WebSockets.
- WebSocket auth requires the same owner token as HTTP APIs; tokens must stay local to the owner browser and are never printed during normal server startup.
- Origin allowlist for localhost/127.0.0.1 development origins.
- Server-side host allowlist.
- Server-side cwd normalization and prefix checks.
- Remote cwd values must be absolute POSIX paths and cannot contain home expansion, control characters, command substitution, or shell metacharacters.
- No browser-provided raw shell commands.
- Strict tmux session-name sanitization.
- Configured Codex commands are parsed as safe argv and must execute the simple name `codex` or an absolute path ending in `/codex`.
- SSH BatchMode enabled by default.
- SSH host key checking is forced on for adapter connections.
- SSH adapter uses connect and server-alive timeouts to surface sleeping or disconnected hosts.
- Explicit termination runs an allowlisted `tmux kill-session` command for the known server-side session name.
- Browser terminal resize requests resize the PTY and request `tmux resize-window` only for the known server-side session name.
- Authenticated host diagnostics check only server-side allowlisted host IDs and return bounded, secret-free error text.
- Server-side active session, per-host session, idle timeout, and terminal input byte limits.
- Audit event hooks for session lifecycle, host diagnostics, and auth failures.
- Audit records include structured result metadata but do not include owner tokens, SSH keys, terminal input, or terminal output by default.
- SQLite state stores session metadata only; terminal transcripts are not persisted by default.
- Local audit and SQLite state files are chmodded to local-user-only permissions.
- LaunchAgent stdout/stderr logs stay under ignored `.local/logs`.
- Local secrets excluded by `.gitignore`.

## Local-only operating assumptions

The production path is still a local app, not a multi-user web service. `npm run start:prod` serves the compiled React UI from the backend on loopback. The owner token protects against casual cross-process access on the same Mac, but any local process or browser extension that can read session storage, inspect network traffic, or access `.env.local` should be treated as privileged.

Do not port-forward, reverse-proxy, or expose codex-mux outside the MacBook without replacing the local owner-token model with real network-facing authentication and revisiting this threat model.

## Threat model

The expected attacker is a local process, browser extension, compromised webpage with local-network reachability, or someone with access to the owner's Mac account. The app assumes the owner controls the Mac login session, the local filesystem, `~/.ssh/config`, and the browser profile used to open codex-mux.

The app does not trust browser-provided hostnames, cwd values, terminal sizes, session IDs, or input byte lengths. It validates those at the HTTP/WebSocket boundary or before constructing SSH/tmux commands. The remote host is trusted only to run the configured Unix account, tmux, and Codex; it is not trusted with local owner-token secrets.

## Accepted risks

- The owner token is a local bearer token. Any local process, browser extension, or user with read access to `.env.local` or browser storage can act as the owner.
- The WebSocket URL includes the token query parameter for compatibility with the local frontend connection path. Keep the app on loopback and avoid external proxies or shared browser logs.
- Terminal input and output are live privileged data. They are not persisted by codex-mux by default, but they are visible to the local browser, xterm.js, the remote shell, tmux, and Codex.
- Stale persisted sessions are metadata about remote tmux sessions, not proof that the remote session still exists or is safe to attach.
- The LaunchAgent runs as the owner. It does not provide privilege separation from the owner's macOS account.

## Non-goals

- Multi-user access, RBAC, organization policy enforcement, or centralized auditing.
- Internet-facing deployment, public TLS termination, or SSO.
- SSH password management or host-key onboarding through the web UI.
- Arbitrary command execution from the browser.
- Terminal transcript capture, replay, indexing, or redaction.

## Rotate Owner Token

1. Stop codex-mux: stop the terminal process, or run `launchctl bootout gui/$(id -u) ~/Library/LaunchAgents/com.codex-mux.local.plist` if installed as a LaunchAgent.
2. Generate a replacement token locally:

   ```bash
   node -e "console.log(crypto.randomBytes(32).toString('base64url'))"
   ```

3. Replace only the `CODEX_MUX_OWNER_TOKEN=` value in `.env.local`.
4. Restart codex-mux.
5. Lock and unlock the browser UI with the new token. Any old browser session should fail after the backend restart.

Do not commit or paste either the old or new token.

## Reset Local State

Stop codex-mux before resetting state. Move or delete `.local/state/codex-mux.sqlite` and, if you intentionally want to clear audit history, `.local/audit/audit.jsonl`. This removes local metadata only. It does not terminate remote tmux sessions.

After a reset, inspect remote hosts manually:

```bash
ssh <alias> tmux ls
```

Kill only the tmux sessions you recognize as safe to remove.

## Safely Add A Host

1. Create or update a `~/.ssh/config` alias and verify `ssh <alias>` works from Terminal with host key checking enabled.
2. Install and verify `tmux` and `codex` on the remote host.
3. Authenticate Codex on the remote host as the same Unix user.
4. Pick the smallest useful absolute `allowedCwds` parent directory.
5. Add a disabled host entry to `config/hosts.local.json`.
6. Run `npm run doctor`.
7. Enable the host and call `/api/hosts/<hostId>/test` with the owner token.
8. Start with a low-risk project directory before using sensitive repositories.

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
