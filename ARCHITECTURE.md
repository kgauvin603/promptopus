# Architecture

## Goal

Display multiple live, interactive Codex CLI sessions on one local web page. Each session maps to one allowlisted SSH host/remote cwd or one allowlisted local Mac project cwd, runs under tmux, and is controlled through xterm.js over a WebSocket.

## Data flow

```text
Browser xterm.js pane
  -> WebSocket /ws/terminal with owner-token auth
  -> Fastify backend on 127.0.0.1
  -> SessionManager
  -> HostRegistry resolves saved host ID and optional SSH key ID
  -> SQLite session metadata in .local/state/codex-mux.sqlite
  -> Optional Codex resume lookup by targetId + exact normalized cwd + session name
  -> SshTmuxCodexAdapter or LocalTmuxCodexAdapter
  -> SSH path: local node-pty process running /usr/bin/ssh or ssh with argv
     (falls back to piped child_process SSH argv if explicitly allowed)
  -> Local path: local node-pty process running tmux argv directly, no SSH
  -> tmux session running codex, codex resume <safeResumeArg>, or codex resume --last
```

Output flows back in reverse.

Large prompt delivery uses the same WebSocket and `SessionManager.sendPrompt` terminal-write path as typed terminal input. The browser computes prompt metrics and risk warnings locally, then sends either the full prompt or a short reference prompt. For local Mac project sessions, `savePromptSpecificationAndSendReference` first writes the full specification into the allowlisted project through `SpecificationFileService`, verifies the file, then calls the normal prompt delivery path with the reference instruction.

## Components

- `apps/web`: React app, terminal grid, auth gate, session create form, SSH key and saved-host/local-target management panels.
- `apps/server`: HTTP API, WebSocket broker, host allowlist, SSH key registry, session manager, adapters, audit log.
- `packages/shared`: Shared protocol and TypeScript data contracts.
- `config`: Local host and SSH key registries. `hosts.local.json` and `ssh-keys.local.json` are ignored by git.
- `.local`: Ignored local SQLite database, JSONL audit log, logs, and managed SSH private key vault.
- `prompts`: Codex implementation work orders.

Prompt safety is split across small modules:

- `PromptMetrics` and token estimation run in the web app and are intentionally non-blocking approximations.
- `PromptRiskEvaluator` combines prompt metrics, server-provided thresholds, and optional context metadata.
- `CodexContextStatus` is carried in the shared protocol. It is currently `unavailable` for terminal adapters because the Codex CLI does not expose reliable context usage through the app's terminal path.
- `SpecificationFileService` performs server-side project-root validation, atomic-ish local file writes, duplicate filename allocation, and file verification before any reference prompt is sent.

Usage telemetry is isolated behind `CodexUsageTelemetry`. It consumes structured Codex App Server method payloads, not terminal text:

- `thread/tokenUsage/updated` updates context usage by stable Codex thread id.
- `turn/completed` increments completed turn counts by thread id and deduplicates turn ids across reconnects.
- `account/usage/read` normalizes dashboard account token usage when an App Server transport/provider is available.

When `PROMPTOPUS_LOCAL_APP_SERVER_TELEMETRY=true`, each fresh local tmux session gets a private `127.0.0.1` Codex App Server and a separate loopback proxy endpoint. The Codex TUI uses `--remote` against the proxy; the proxy forwards the TUI's one structured connection while observing its notifications. This is necessary because App Server turn notifications are scoped to the TUI-owned WebSocket and a second observer cannot resume that in-memory rollout. The first `thread/started` event maps the stable thread ID to the Promptopus session. The App Server and proxy stop only when that managed local session is killed or deleted; browser detach/disconnect leaves them running. SSH telemetry is intentionally out of scope.

The frontend receives a sanitized `UsageMetricsSnapshot` in `hello` and `usageMetricsUpdated`. If structured telemetry is unavailable, the UI displays `Unavailable` and does not estimate missing context or account values. Cached values are marked stale while the WebSocket is disconnected.

Terminal layout is a frontend concern carried in the `hello` protocol as `TerminalLayoutConfiguration`. The backend validates `PROMPTOPUS_TERMINAL_HEIGHT`, `PROMPTOPUS_TERMINAL_MAX_HEIGHT`, and `PROMPTOPUS_COLLAPSE_INACTIVE_SESSIONS`; the React workbench applies them as CSS variables. xterm.js owns terminal scrollback inside a bounded viewport, while `FitAddon` and `ResizeObserver` keep rows/columns synchronized with the backend PTY. Page-level terminal output scrolling is intentionally avoided.

## Adapter boundary

`TerminalProcess` is intentionally small:

- `write(data)`
- `resize(cols, rows)`
- `kill()`
- `onData(callback)`
- `onExit(callback)`
- optional `onStructuredEvent(callback)` for Codex App Server telemetry and other structured session events

This keeps the UI and WebSocket layer independent of whether the process is mock, SSH/tmux, local PTY, or Codex app-server.

## Local-only deployment

The backend defaults to `127.0.0.1:4321`. Vite runs at `127.0.0.1:5173` and proxies API/WebSocket requests to the backend during development. A production build can be served by the backend after `npm run build`.

Production mode runs the compiled backend and serves `apps/web/dist` directly. The optional per-user LaunchAgent starts the compiled backend as the owner, forces the bind host to `127.0.0.1`, and writes stdout/stderr under `.local/logs`.

The local start/stop scripts provide a lighter one-owner process lifecycle without installing a LaunchAgent. `npm run local:start` runs the compiled server directly with `node`, forces loopback binding, writes PID/URL/start timestamp files under `.local/runtime`, and appends logs to `.local/logs/codex-mux.out.log` and `.local/logs/codex-mux.err.log`. `npm run local:stop` signals only the local backend process; server shutdown persists session metadata, closes local WebSocket and SSH/PTY handles, and marks SSH/tmux sessions detached/stale without sending `/quit` or killing remote tmux sessions.

`npm run local:save-stop` is the explicit alternate shutdown path. It calls an owner-token-protected local endpoint that asks active SSH/tmux/Codex sessions to run the existing Save & close flow, waits for a bounded interval, then performs normal local stop. This is intentionally separate because it asks Codex sessions to exit.

Persistent local state is split from runtime-only files:

- `.env.local`: owner token and local env settings.
- `config/hosts.local.json`: saved host inventory.
- `config/ssh-keys.local.json`: SSH key registry metadata.
- `.local/ssh-keys`: managed uploaded private keys.
- `.local/state`: SQLite sessions and Codex resume memory.
- `.local/audit`: JSONL audit log.
- `.local/logs`: local process logs.
- `.local/runtime`: PID/URL/start timestamp files that can be removed if stale.

Binding to a non-loopback address requires `CODEX_MUX_ALLOW_NON_LOOPBACK=true`. That override is intentionally explicit because the app is a privileged local control plane, not an internet-facing service.

The production smoke script starts the compiled backend on a temporary loopback port, checks `/healthz`, verifies unauthenticated `/api/hosts` fails, and verifies authenticated `/api/hosts` succeeds. It uses temporary ignored state and audit files.

## Session lifetime

Session metadata is persisted in SQLite under `.local/state/`. The persisted session model is:

- `id`
- `host_id`
- `cwd`
- `tmux_name`
- `name`
- `adapter`
- `status`
- `created_at`
- `updated_at`

Nullable exit and error fields are stored for local state transitions. Browser refreshes detach local renderers but leave the backend process running. Backend restarts lose the local PTY process, so non-exited SSH/tmux and local-tmux rows are restored as `stale`; Attach re-validates the server-side host/target and cwd allowlist, then launches either SSH to `tmux attach-session -t <tmux_name>` or local `tmux attach-session -t <tmux_name>`.

Codex resume memory is stored separately in `codex_resume_memory`. A logical Codex session is keyed by `host_id`, exact normalized cwd, and an explicit user-provided session name. When a named SSH/tmux/Codex or local-tmux/Codex session starts with resume enabled, `SessionManager` looks up available resume memory for that exact key. The adapter never executes a stored display command string; it constructs argv from the server-side `codexCommand` and the stored strategy:

- `session-id`: run `codex resume <safeResumeArg>`.
- `last-in-cwd`: run `codex resume --last` from the same remote cwd.

External resume import uses the same table and key. The UI or `npm run resume:import` sends a target id, allowlisted cwd, explicit session name, and either a UUID or an exact `codex resume <uuid>` paste. The backend validates the exact target/cwd/name binding, extracts only the UUID, stores `strategy: "session-id"` with `source: "external-import"`, and returns redacted metadata to the browser. On the next matching start, the adapter receives the validated stored resume arg and builds `codex resume <uuid>` server-side; raw pasted command text is never executed or persisted as executable input.

When `Save & close` is requested, `SessionManager` asks the adapter to send `tmux send-keys -t <known-session> C-u '/quit' Enter`. SSH sessions send that through a separate authenticated SSH control command; local sessions run local `tmux send-keys` directly with argv. If Codex does not exit after the first wait, the adapter sends `/exit` the same way. The manager also watches the local process and can poll `tmux has-session` for the known session name. On clean exit, it strips ANSI escape sequences from a bounded rolling output buffer and stores `session-id` only if a safe id was printed; otherwise it stores `last-in-cwd`. Timeout or persistence failure stores `not-captured` with a reason. `Delete` removes the card/session row without deleting resume memory; `Forget resume` marks the matching resume memory forgotten.

Audit events are appended to JSONL and mirrored into an indexed SQLite `audit_events` table with timestamp, type, actor, result, optional session/host/cwd/adapter, and JSON metadata. Terminal input and output transcripts are not stored by default. Runtime state and audit files are chmodded to local-user-only permissions.

Failed auth audit metadata records pathnames without query strings so accidental token-bearing query parameters are not written into the audit log by this hook.

## Host and key registries

`HostRegistry` loads `config/hosts.local.json` and validates every enabled host or local target before it can be used. Real SSH hosts are either alias-backed through `sshAlias` or structured through `ssh.host`, `ssh.port`, `ssh.user`, and `ssh.identityKeyId`. Local Mac project targets use `adapter: "local-tmux-codex"` and contain only local cwd allowlists plus server-side `codexCommand`/`tmuxPrefix`; they must not contain SSH fields. The browser sees safe summaries and selects only saved target IDs when starting sessions.

`SshKeyRegistry` loads `config/ssh-keys.local.json`, keeps managed keys under `.local/ssh-keys`, and returns only safe metadata to HTTP clients. Structured enabled hosts resolve `identityKeyId` to a server-side key path during registry validation. That resolved path is never returned in host summaries.

The SSH/tmux adapter builds OpenSSH argv arrays directly and prefers `/usr/bin/ssh` on macOS when present. Alias mode appends the allowlisted alias. Structured mode appends `-i <resolved-key-path> -o IdentitiesOnly=yes -p <port> <user>@<host>`, including port 22 as `-p 22`; it never formats the target as `user@host:port`. Both modes keep `StrictHostKeyChecking=yes` and never accept browser-provided SSH options.

The local-tmux adapter builds local `tmux` argv arrays directly and requires `node-pty` for production interaction and resize. Local startup preflight validates the target config, exact cwd existence, directory type, cwd allowlist, `node-pty`, `tmux`, and Codex command resolution before creating a terminal card. The backend resolves local executables through the process `PATH`, common macOS install paths, `$HOME/.local/bin`, `$HOME/bin`, and optional `CODEX_MUX_LOCAL_PATH_EXTRA`; the browser never supplies executable names. The adapter starts or attaches with `tmux new-session -A -s <safe-name> 'cd <safe-local-cwd> && exec codex...'`, where the cwd is a validated allowlisted local path and the Codex command comes only from server-side config. Local project discovery is owner-authenticated, lists immediate child directories under `CODEX_MUX_LOCAL_PROJECT_ROOTS`, skips hidden directories and symlinks, and does not read project contents.

Promptopus-managed Codex launches add server-side Codex CLI config overrides before any `resume` subcommand. By default they pass `-c tui.animations=false` and `-c 'tui.pet="disabled"'` so new local and SSH sessions start without TUI animations or the terminal assistant. The overrides are controlled by `CODEX_MUX_CODEX_TUI_ANIMATIONS` and `CODEX_MUX_CODEX_TUI_PET`; setting either to `inherit` lets normal Codex configuration layers decide. Promptopus does not edit `~/.codex/config.toml`.

## Why tmux

A browser refresh should not be equivalent to killing an agent. tmux provides a stable remote terminal target that can be reattached. The app should kill tmux sessions only through explicit destructive controls.

When the user explicitly terminates a session, the SSH/tmux adapter requests `tmux kill-session -t <tmux_name>` over SSH using the server-side host allowlist and strict SSH options. The local-tmux adapter requests `tmux kill-session -t <tmux_name>` locally for only the known managed session. Backend shutdown uses a separate local dispose path so remote tmux sessions and local tmux sessions remain reattachable where possible after restart.

## Why not expose Codex app-server directly

The app-server path is valuable for structured event and approval UX, but the initial implementation uses raw terminal multiplexing because direct keyboard interaction with the Codex TUI is the product requirement. The app-server prompt is included as an optional second adapter.
