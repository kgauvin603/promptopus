# Architecture

## Goal

Display multiple live, interactive Codex CLI sessions on one local web page. Each session maps to one allowlisted SSH host and cwd, runs under tmux, and is controlled through xterm.js over a WebSocket.

## Data flow

```text
Browser xterm.js pane
  -> WebSocket /ws/terminal with owner-token auth
  -> Fastify backend on 127.0.0.1
  -> SessionManager
  -> SQLite session metadata in .local/state/codex-mux.sqlite
  -> SshTmuxCodexAdapter
  -> local node-pty process running ssh -tt <alias> <remote command>
  -> remote tmux session running codex
```

Output flows back in reverse.

## Components

- `apps/web`: React app, terminal grid, auth gate, session create form.
- `apps/server`: HTTP API, WebSocket broker, host allowlist, session manager, adapters, audit log.
- `packages/shared`: Shared protocol and TypeScript data contracts.
- `config`: Local host inventory. `hosts.local.json` is ignored by git.
- `.local`: Ignored local SQLite database and JSONL audit log.
- `prompts`: Codex implementation work orders.

## Adapter boundary

`TerminalProcess` is intentionally small:

- `write(data)`
- `resize(cols, rows)`
- `kill()`
- `onData(callback)`
- `onExit(callback)`

This keeps the UI and WebSocket layer independent of whether the process is mock, SSH/tmux, local PTY, or Codex app-server.

## Local-only deployment

The backend defaults to `127.0.0.1:4321`. Vite runs at `127.0.0.1:5173` and proxies API/WebSocket requests to the backend during development. A production build can be served by the backend after `npm run build`.

Production mode runs the compiled backend and serves `apps/web/dist` directly. The optional per-user LaunchAgent starts the compiled backend as the owner, forces the bind host to `127.0.0.1`, and writes stdout/stderr under `.local/logs`.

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

Nullable exit and error fields are stored for local state transitions. Browser refreshes detach local renderers but leave the backend process running. Backend restarts lose the local PTY/SSH process, so non-exited SSH/tmux rows are restored as `stale`; Attach re-validates the server-side host and cwd allowlist and launches SSH to `tmux attach-session -t <tmux_name>`.

Audit events are appended to JSONL and mirrored into an indexed SQLite `audit_events` table with timestamp, type, actor, result, optional session/host/cwd/adapter, and JSON metadata. Terminal input and output transcripts are not stored by default. Runtime state and audit files are chmodded to local-user-only permissions.

Failed auth audit metadata records pathnames without query strings so accidental token-bearing query parameters are not written into the audit log by this hook.

## Why tmux

A browser refresh should not be equivalent to killing an agent. tmux provides a stable remote terminal target that can be reattached. The app should kill tmux sessions only through explicit destructive controls.

When the user explicitly terminates a session, the SSH/tmux adapter requests `tmux kill-session -t <tmux_name>` over SSH using the server-side host allowlist and strict SSH options. Backend shutdown uses a separate local dispose path so remote tmux sessions remain reattachable after restart.

## Why not expose Codex app-server directly

The app-server path is valuable for structured event and approval UX, but the initial implementation uses raw terminal multiplexing because direct keyboard interaction with the Codex TUI is the product requirement. The app-server prompt is included as an optional second adapter.
