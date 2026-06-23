# Codex project instructions

You are working on `codex-mux`, a local-only privileged internal web console for multiplexed SSH/tmux Codex CLI sessions.

## Non-negotiable security constraints

- Do not accept arbitrary SSH hosts from the browser.
- Do not accept arbitrary raw shell commands from the browser.
- Do not disable SSH host key checking.
- Do not store SSH passwords.
- Do not commit `.env.local`, `config/hosts.local.json`, `.local/`, or generated tokens.
- Do not commit managed SSH keys, `*.key`, `*.pem`, OpenAI credentials, or Codex resume session IDs from real owner sessions.
- Keep the backend bound to `127.0.0.1` by default.
- Preserve owner-token auth unless replacing it with a stronger local auth mechanism.
- Any adapter that can run code must be server-side allowlisted and audited.
- Do not modify `.local/`, `config/*.local.json`, uploaded keys, or persisted resume memory unless the owner explicitly asks for local-state changes.
- Do not push to any remote repository unless the owner explicitly asks for a push.

## Preferred implementation style

- TypeScript strict mode.
- Small modules with explicit interfaces.
- Validate untrusted input at the HTTP/WebSocket boundary.
- Keep shared protocol changes in `packages/shared` first.
- Add or update tests when changing protocol/session behavior.
- Favor safe defaults and explicit operator overrides.

## Commands to run before finalizing changes

```bash
npm run typecheck
npm run build
npm run doctor
```

If a command cannot run because dependencies are missing, explain exactly what is missing and how to install it on macOS.

Before sharing or committing, also run the available tests and scan staged/source files for private keys, owner tokens, OpenAI API keys, real IPs, private local paths, and real Codex resume IDs. Use placeholders in committed examples.
