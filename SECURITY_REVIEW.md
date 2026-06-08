# Security Review

Date: 2026-06-08

Scope: local-only `codex-mux` web console, Fastify/WebSocket backend, React terminal UI, host registry, SSH/tmux adapter, local persistence, audit logging, docs, and tests.

## Executive Summary

No unresolved critical issues were found for the intended single-user, loopback-only deployment. I fixed several high-risk gaps before real use: confirmed browser termination now requests a remote `tmux kill-session`, backend shutdown disposes local terminal processes without destroying recoverability, browser WebSocket auth no longer places the owner token in the URL, non-loopback binding requires an explicit override, SSH connections now have timeout/keepalive options, and local audit/SQLite files are chmodded to local-user-only permissions.

This is still privileged local infrastructure. Before use, accept that any same-user local process with the owner token can control sessions, terminal output can expose secrets on screen, cwd allowlists do not resolve remote symlinks, and remote termination may fail when the host is asleep or unreachable.

## Findings

| ID | Severity | Status | Finding | Mitigation |
| --- | --- | --- | --- | --- |
| SR-001 | High | Fixed | The UI's confirmed `Kill` action only killed the local SSH client, which could leave Codex running inside remote tmux while the UI marked the session exited. | `SshTmuxCodexProcess.kill()` now requests `tmux kill-session -t <known tmuxName>` over SSH using strict host key checking, safe tmux-name quoting, and the server-side host allowlist. |
| SR-002 | High | Fixed | Backend shutdown did not close WebSocket clients or dispose active terminal processes; mock sessions could keep the test/dev process alive, and SSH cleanup needed to preserve restart recoverability. | Added `TerminalProcess.dispose()`, `SessionManager.close()`, WebSocket termination on Fastify close, and tests proving SSH sessions remain recoverable rather than being marked exited. |
| SR-003 | High | Fixed | Accidental `CODEX_MUX_HOST=0.0.0.0` would expose the privileged backend outside loopback without an explicit acknowledgement. | Added `CODEX_MUX_ALLOW_NON_LOOPBACK`; non-loopback binds are refused unless it is set to `true`. |
| SR-004 | Medium | Fixed | Browser WebSocket connections put the owner token in the URL query string, increasing exposure through browser tooling and incidental logs. | Browser now sends an encoded owner-token WebSocket subprotocol. Server supports this path and retains legacy URL/header support for compatibility. |
| SR-005 | Medium | Fixed | SQLite WAL/SHM sidecars and audit JSONL permissions depended partly on process umask. | Audit directories/files and SQLite database/WAL/SHM files are explicitly chmodded to `0700`/`0600`; tests cover this. |
| SR-006 | Medium | Mitigated | Sleeping remote hosts, dead SSH sessions, or network stalls could hang longer than necessary. | SSH args now include `ConnectTimeout=10`, `ServerAliveInterval=30`, and `ServerAliveCountMax=3`. |
| SR-007 | Medium | Accepted | Remote cwd allowlists are lexical prefix checks and do not resolve remote symlinks. | Keep `allowedCwds` narrow and avoid symlinked project roots that point outside the intended tree. Add remote `realpath` validation before broader deployment. |
| SR-008 | Medium | Accepted | A malicious local process or same-origin script with the owner token can control all sessions. | Intended deployment is single-user loopback. Do not share the token; lock the UI when not in use. Add SSO/RBAC before any network or multi-user use. |
| SR-009 | Medium | Accepted | Terminal output, xterm scrollback, and in-memory browser backlog can expose secrets typed or printed by Codex/remote tools. | No transcript persistence was found, and audit logs do not store terminal output. Avoid typing secrets into sessions; add redaction/encrypted transcript policy before storing transcripts. |
| SR-010 | Low | Accepted | Origin allowlist accepts loopback origins on arbitrary ports to support Vite fallback ports. | Owner token is still required. Tighten to exact configured origins if hostile local web pages are in scope. |
| SR-011 | Low | Accepted | Audit logs capture lifecycle metadata but not auth failures, remote kill success/failure as structured events, or a signed/tamper-evident chain. | Sufficient for local debugging. Add structured audit viewer and tamper evidence before regulated or shared use. |
| SR-012 | Low | Accepted | Native dependencies (`node-pty`, `better-sqlite3`) and broad semver ranges require routine patching. | `package-lock.json` pins installs; `npm audit` reports zero vulnerabilities as of this review. Re-run audit before upgrades/use. |

## Coverage Added

- WebSocket auth accepts encoded subprotocol tokens and rejects bad tokens/origins.
- Non-loopback bind guard rejects `0.0.0.0` unless explicitly overridden.
- Audit log and SQLite runtime files are local-user-only.
- Server shutdown disposes local SSH processes without marking remote tmux sessions exited.
- SSH command tests now cover connect/server-alive options and the remote `tmux kill-session` termination command.
- Mock WebSocket integration test now authenticates without a URL token and completes cleanly.

## Accepted Risks Before Use

- Keep the backend bound to `127.0.0.1`; do not set `CODEX_MUX_ALLOW_NON_LOOPBACK=true` for normal use.
- Verify remote termination manually with `ssh <alias> tmux ls` if the host was asleep, disconnected, or unstable during `Kill`.
- Do not put secrets in `codexCommand`, session names, cwd paths, or terminal input/output.
- Treat `~/.ssh/config` aliases as trusted operator configuration; a malicious alias can still use SSH features such as `ProxyCommand`.
- Keep `allowedCwds` to the smallest useful remote parent and avoid symlink escapes.
- Re-run `npm audit`, typecheck, build, doctor, and tests after dependency changes.

## Commands Run

- `npm audit --omit=dev --json`: 0 vulnerabilities.
- `npm audit --json`: 0 vulnerabilities.
- `npm run typecheck`: passed.
- `npm run build`: passed; Vite emitted a non-failing chunk-size warning for a 502.61 kB minified JS chunk.
- `npm run doctor`: passed overall; `tmux` is a warning because it is not installed and the current enabled host config does not require SSH tooling.
- `npm test`: passed after lifecycle fixes.
