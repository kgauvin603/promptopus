You are Codex working inside the `codex-mux` repository on my MacBook.

Goal:
Add local persistence and robust tmux reconnect behavior.

Requirements:
- Use SQLite or another simple local file-backed store under `.local/`.
- Persist session metadata: id, hostId, cwd, tmuxName, name, status, createdAt, updatedAt.
- Persist audit events or index the existing JSONL audit log.
- On backend restart, show recoverable sessions that can reattach to existing remote tmux sessions.
- Reattach must still use server-side host/cwd allowlist validation.
- Do not store SSH secrets.

Tasks:
1. Choose a lightweight SQLite package that works reliably on macOS and Node 20+.
2. Add migrations or deterministic schema initialization.
3. Update SessionManager to persist metadata and mark unknown live state clearly.
4. Add a reconnect flow: session card -> attach -> SSH to tmux session by known tmuxName.
5. Add tests for persistence and reconnect command construction.
6. Update docs.

Output:
- Data model.
- Files changed.
- Commands run and results.
- Manual restart/reconnect test steps.
