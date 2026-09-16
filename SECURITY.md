# Security model

## Intended deployment

- Single-user MacBook.
- Backend bound to `127.0.0.1`.
- Browser access from the same MacBook only.
- Optional per-user macOS LaunchAgent, running as the owner without `sudo`.
- SSH hosts are saved server-side through either `~/.ssh/config` aliases or structured host/IP records backed by the local key registry.
- Remote hosts use least-privilege Unix accounts.

## Primary assets

- SSH access to configured hosts.
- Imported private SSH keys under `.local/ssh-keys`.
- SSH key registry metadata in `config/ssh-keys.local.json`.
- Codex credentials on local and remote hosts.
- Source code reachable through configured cwd allowlists.
- Terminal input/output data.
- Codex resume memory in `.local/state/codex-mux.sqlite`.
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
- Browser-provided host IDs resolve to server-side host records; browser code never constructs SSH commands or sends arbitrary key paths.
- Managed SSH private keys are copied under `.local/ssh-keys` with `0600` file mode and a `0700` directory.
- Key import rejects empty files, oversized files, directories, symlinks, suspicious filenames, and files that do not look like private keys.
- Key list APIs return only safe metadata: ID, label, enabled state, created timestamp, fingerprint when available, and managed/external status.
- Managed key deletion is blocked while an enabled saved host references that key.
- External key registry entries are treated as read-only references and are not deleted from disk by codex-mux.
- Private key passphrases are not stored. Passphrase-protected keys may not produce fingerprints or may fail non-interactive SSH because BatchMode is the default.
- Server-side cwd normalization and prefix checks.
- Remote cwd values must be absolute POSIX paths and cannot contain home expansion, control characters, command substitution, or shell metacharacters.
- No browser-provided raw shell commands.
- Strict tmux session-name sanitization.
- Configured Codex commands are parsed as safe argv and must execute the simple name `codex` or an absolute path ending in `/codex`.
- Codex resume memory stores only bounded strategy/id metadata, not full terminal transcripts.
- Resume arguments must match a conservative safe-character pattern before they can be stored or used.
- The browser never sends raw resume commands; the backend constructs `codex resume <safeResumeArg>` or `codex resume --last` from server-side `codexCommand` config and locally persisted resume memory.
- SSH BatchMode enabled by default.
- SSH host key checking is forced on for adapter connections.
- SSH adapter uses connect and server-alive timeouts to surface sleeping or disconnected hosts.
- Explicit termination runs an allowlisted `tmux kill-session` command for the known server-side session name.
- Browser terminal resize requests resize only the local PTY through `node-pty`; resize handling must not write tmux commands into the terminal stream.
- Authenticated host diagnostics check only server-side allowlisted host IDs and return bounded, secret-free error text.
- Server-side active session, per-host session, idle timeout, and terminal input byte limits.
- Audit event hooks for session lifecycle, host diagnostics, and auth failures.
- Audit records include structured result metadata but do not include owner tokens, SSH keys, terminal input, or terminal output by default.
- Resume audit records use redacted resume metadata rather than full resume arguments.
- SQLite state stores session metadata only; terminal transcripts are not persisted by default.
- Local audit and SQLite state files are chmodded to local-user-only permissions.
- LaunchAgent stdout/stderr logs stay under ignored `.local/logs`.
- `local:start`, `local:stop`, and wrapper scripts preserve `.env.local`, config files, uploaded SSH keys, SQLite state, audit logs, and resume memory.
- Wrapper `.command` files contain only absolute `cd` plus `npm run local:*` commands; they contain no owner token, private key contents, or resume strings.
- Local secrets and key registries excluded by `.gitignore`.

## Local-only operating assumptions

The production path is still a local app, not a multi-user web service. `npm run start:prod` serves the compiled React UI from the backend on loopback. The owner token protects against casual cross-process access on the same Mac, but any local process or browser extension that can read session storage, inspect network traffic, or access `.env.local` should be treated as privileged.

Do not port-forward, reverse-proxy, or expose codex-mux outside the MacBook without replacing the local owner-token model with real network-facing authentication and revisiting this threat model.

## Threat model

The expected attacker is a local process, browser extension, compromised webpage with local-network reachability, or someone with access to the owner's Mac account. The app assumes the owner controls the Mac login session, the local filesystem, `~/.ssh/config`, `.local/ssh-keys`, and the browser profile used to open codex-mux.

The app does not trust browser-provided hostnames, cwd values, terminal sizes, session IDs, or input byte lengths. It validates those at the HTTP/WebSocket boundary or before constructing SSH/tmux commands. The remote host is trusted only to run the configured Unix account, tmux, and Codex; it is not trusted with local owner-token secrets.

## Accepted risks

- The owner token is a local bearer token. Any local process, browser extension, or user with read access to `.env.local` or browser storage can act as the owner.
- Any user or process with access to the owner's local filesystem can copy managed private keys from `.local/ssh-keys` or key metadata from `config/ssh-keys.local.json`. macOS account security and disk encryption are part of the security boundary.
- The WebSocket URL includes the token query parameter for compatibility with the local frontend connection path. Keep the app on loopback and avoid external proxies or shared browser logs.
- Terminal input and output are live privileged data. They are not persisted by codex-mux by default, but they are visible to the local browser, xterm.js, the remote shell, tmux, and Codex.
- Codex resume metadata is treated as sensitive local metadata. A stored strategy, captured id, or imported external session id may allow the same local or remote Codex user to reopen a prior Codex conversation, so protect `.local/state/codex-mux.sqlite` with the same local-account assumptions as session metadata.
- Imported Codex session IDs are not SSH private keys or OpenAI credentials, but they can point to prior Codex conversation context for the same Codex account/user. The browser can submit only a UUID or an exact `codex resume <uuid>` string for validation; the backend never executes pasted text and constructs resume commands server-side.
- Uploaded private keys remain local to the Mac user account under `.local/ssh-keys`. Backups should either protect this directory with SSH-key-grade controls or intentionally exclude it.
- Normal local stop does not revoke, kill, or `/quit` remote sessions. Use UI `Kill` when remote tmux work should stop, or `local:save-stop` when active Codex sessions should exit and capture resume memory before local shutdown.
- Stale persisted sessions are metadata about remote tmux sessions, not proof that the remote session still exists or is safe to attach.
- The LaunchAgent runs as the owner. It does not provide privilege separation from the owner's macOS account.

## Non-goals

- Multi-user access, RBAC, organization policy enforcement, or centralized auditing.
- Internet-facing deployment, public TLS termination, or SSO.
- SSH password management or host-key onboarding through the web UI.
- SSH private key passphrase storage.
- Arbitrary command execution from the browser.
- Terminal transcript capture, replay, indexing, or redaction.

## Rotate Owner Token

1. Stop codex-mux: stop the terminal process, or run `launchctl bootout gui/$(id -u) ~/Library/LaunchAgents/com.promptopus.local.plist` if installed as a LaunchAgent.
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

To reset saved SSH setup, move or delete `config/hosts.local.json`, `config/ssh-keys.local.json`, and `.local/ssh-keys` after confirming you have backups of any keys you still need. Running `npm run init:local` recreates empty/default local config files.

To wipe only Codex resume memory, stop codex-mux and run:

```bash
sqlite3 .local/state/codex-mux.sqlite 'DELETE FROM codex_resume_memory;'
```

If `sqlite3` is not installed, use the UI `Forget resume` action per saved logical session, or move the full `.local/state/codex-mux.sqlite` database after accepting that this also clears local session metadata.

After a reset, inspect remote hosts manually:

```bash
ssh <alias> tmux ls
```

Kill only the tmux sessions you recognize as safe to remove.

## Safely Add A Host

1. Prefer an OpenSSH alias when you already manage keys in `~/.ssh/config`; otherwise import a private key into the managed key vault from the web UI or `npm run ssh-key:import`.
2. Verify the equivalent command from Terminal first, for example `ssh -i my-remote-key.key opc@203.0.113.10`, and accept only the expected host key.
3. Install and verify `tmux` and `codex` on the remote host.
4. Authenticate Codex on the remote host as the same Unix user.
5. Pick the smallest useful absolute `allowedCwds` parent directory.
6. Add a disabled saved host through the web UI, `npm run host:add`, or `config/hosts.local.json`.
7. Run `npm run doctor`.
8. Enable the host and call `POST /api/hosts/<hostId>/test` with the owner token.
9. Start with a low-risk project directory before using sensitive repositories.

Structured host/IP validation rejects whitespace, URL schemes, shell metacharacters, command substitution, unsafe usernames, invalid ports, missing key IDs, disabled key IDs, relative cwd values, home expansion, and unsafe `codexCommand` values. The browser sends only saved host IDs, cwd/session labels, and selected key IDs during setup; it never sends raw SSH options or shell command strings.

## Local Mac Project Targets

`local-tmux-codex` targets run Codex locally on the MacBook as the same macOS user account that runs codex-mux. They do not use SSH keys, SSH aliases, remote usernames, or remote hosts. The backend starts local `tmux` through `node-pty`, changes into an allowlisted local cwd, and launches the server-configured `codexCommand`.

Only allowlist project directories you trust. The local adapter validates absolute paths, rejects `/`, rejects relative paths and `~`, rejects control characters and shell-shaped path strings, and can restrict additions/discovery to `CODEX_MUX_LOCAL_PROJECT_ROOTS`. Local project discovery lists immediate child directories only, ignores hidden entries, skips symlinks, and does not read project file contents.

Local Codex sessions can inspect or modify files that the macOS user account can access if the user instructs Codex to do so. Keep codex-mux bound to `127.0.0.1`; exposing this app to a network would expose a privileged local control plane. `Delete` removes only local UI/session metadata and never deletes project files. `Kill` terminates only the managed local tmux/Codex session. Save & close stores resume metadata only, not full terminal transcripts.

Local cwd allowlisting reduces accidental broad filesystem access, but it is not a sandbox. A local Codex session runs with the same macOS user permissions as codex-mux. Local session preflight checks the exact cwd, allowlist, `node-pty`, local `tmux`, and local Codex before creating a terminal card, and it uses a server-side safe PATH plus optional `CODEX_MUX_LOCAL_PATH_EXTRA` instead of accepting browser-provided commands.

Promptopus-managed Codex sessions apply TUI defaults through Codex CLI `-c` launch overrides. They disable animations and select the Codex-supported disabled pet value by default, but they do not modify global `~/.codex/config.toml` or unrelated Codex preferences. Advanced users can set `CODEX_MUX_CODEX_TUI_ANIMATIONS=inherit` or `CODEX_MUX_CODEX_TUI_PET=inherit` to defer to their normal Codex config.

## Large Prompt Handling

`Send prompt` content is transient inside codex-mux. The browser does not store prompt bodies in localStorage, and the backend must not log or persist prompt bodies. Audit entries record metadata only: session ID, byte count, line count, bracketed-paste setting, Enter setting, success/failure, and an error category on failure.

Prompt content is still sent to the Codex CLI running inside the managed terminal session. Treat it as content provided to Codex; it may appear in Codex history, model/provider telemetry governed by Codex configuration, terminal output, or files Codex creates.

Prompt token counts are estimates. Promptopus does not use them as authoritative context totals. Newly created local sessions launched with opt-in App Server telemetry can separately display the App Server's structured context usage; other terminal adapters, including SSH, remain unavailable. The warning system must not fabricate context totals.

Promptopus usage metrics use structured Codex App Server telemetry only. The dashboard may show account token usage totals and, for opt-in local sessions, per-session context/turn counts from `thread/tokenUsage/updated` and `turn/completed`. It does not parse terminal text for usage, persist credentials or authentication payloads, or expose App Server endpoints beyond loopback. It intentionally does not display rate limits, remaining quota, plan limits, upgrade messaging, or usage warnings.

`Save to project and send reference` intentionally persists the full prompt in the selected local Mac project. The backend supports this only for `local-tmux-codex` targets, validates the selected cwd against the server-side allowlist, resolves the destination path, rejects traversal and control characters, creates only project-internal directories, avoids overwriting by allocating a unique name, and verifies the final file before sending a reference prompt. The saved file may contain sensitive task details, so treat `.codex/specifications/` or any configured prompt-spec directory as project source material. Delete saved specification files manually from the project when they are no longer needed.

## Backups

Back up `.env.local`, `config/hosts.local.json`, `config/ssh-keys.local.json`, `.local/state/codex-mux.sqlite`, `.local/audit/audit.jsonl`, and any managed private keys under `.local/ssh-keys` only to storage with the same sensitivity as your SSH keys. Do not put these files in git or shared cloud folders unless the backup is explicitly encrypted and access-controlled.

## Before Sharing Or Pushing

Run these checks before committing or pushing changes:

```bash
npm run typecheck
npm run build
npm run doctor
npm test --workspaces --if-present
git status --short
git ls-files .env.local .local config/hosts.local.json config/ssh-keys.local.json
git ls-files | grep -E '(^\.env\.local$|^\.local/|^config/.*\.local\.json$|\.key$|\.pem$)' || true
git grep -n "private key header text" || true
git grep -n "real owner token value" || true
git grep -n "real API key value" || true
```

Confirm the output shows no tracked `.env.local`, `.local` files, `config/*.local.json`, private keys, real owner tokens, OpenAI API keys, real public host IPs, private local paths, or real Codex resume session IDs. Use documentation IPs such as `203.0.113.10` and placeholders such as `/Users/you/Projects/MyProject` and `00000000-0000-0000-0000-000000000000` in committed examples.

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
