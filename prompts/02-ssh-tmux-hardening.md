You are Codex working inside the `codex-mux` repository on my MacBook.

Goal:
Harden and finish the SSH/tmux/Codex adapter for real hosts.

Requirements:
- Remote session command attaches or creates tmux session and runs `codex` in the allowlisted cwd.
- SSH alias is server-side only and must come from `config/hosts.local.json`.
- CWD must pass allowlist checks.
- Browser must never send a raw shell command.
- SSH host key checking must not be disabled.
- Password prompts should not hang the web app when `CODEX_MUX_SSH_BATCH_MODE=true`.
- Operator-facing errors should be visible in the terminal pane and not crash the server.

Tasks:
1. Review `SshTmuxCodexAdapter.ts`, shell quoting, and tmux command construction.
2. Add unit tests for path allowlist, ssh alias validation, tmux name sanitization, and command construction.
3. Add a clear setup checklist for a real remote host: `~/.ssh/config`, `ssh devbox`, `tmux`, `codex`, and remote Codex auth.
4. Add server-side limits for max sessions and max input message size if not already present.
5. Run typecheck/build/tests.

Output:
- Security-relevant changes.
- Commands run and results.
- Manual real-host test steps.
