You are implementing inside an existing app directory on macOS.

Inspect and modify only the current application directory.

First run:
- pwd
- git status --short
- find . -maxdepth 4 -type f | sort | sed 's#^./##' | head -300
- read apps/server/src/sessions/SessionManager.ts
- read apps/server/src/db/auditLog.ts
- read packages/shared/src/protocol.ts

Goal:
Add production-grade local persistence, reconnect behavior, and auditing.

Requirements:
1. Persistence
- Use a lightweight local database suitable for one-owner MacBook use.
- Prefer SQLite unless there is a strong reason not to.
- Store under .local/state/codex-mux.sqlite by default.
- Persist:
  - session metadata
  - host id
  - cwd
  - tmux name
  - status
  - created/updated timestamps
  - terminal title/name
  - exit info
- Do not store terminal input/output transcripts by default.

2. Reconnect
- Browser refresh should recover session cards from persisted metadata.
- Reattach should connect to the existing remote tmux session when possible.
- If the backend restarts, existing remote tmux sessions should be discoverable from persisted metadata.
- Provide status states:
  - connected
  - detached
  - exited
  - stale
  - error
- Stale sessions should be visibly marked and offer reconnect or cleanup.

3. Audit trail
- Keep JSONL audit log, but make it structured and consistent.
- Log:
  - session.created
  - session.attached
  - session.detached
  - session.terminated
  - session.exited
  - host.tested
  - auth.failed
- Never log owner token, SSH keys, terminal input, or Codex output by default.
- Include session id, host id, cwd, adapter, timestamp, and result.

4. Limits
- Add env-configurable limits:
  - max active sessions
  - max sessions per host
  - idle timeout
- Defaults should be safe for one-owner local use.

5. Documentation
- Update README.md with state file, backup, reset, and cleanup instructions.
- Add a script to list persisted sessions and optionally clean stale/exited sessions.

Validation:
Run:
- npm run typecheck
- npm run build
- mock session smoke test if possible

Output contract:
Return changed files, schema/migration notes, commands run, validation results, and remaining risks.
