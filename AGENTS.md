# Codex project instructions

You are working on `codex-mux`, a local-only privileged internal web console for multiplexed SSH/tmux Codex CLI sessions.

## Non-negotiable security constraints

- Do not accept arbitrary SSH hosts from the browser.
- Do not accept arbitrary raw shell commands from the browser.
- Do not disable SSH host key checking.
- Do not store SSH passwords.
- Do not commit `.env.local`, `config/hosts.local.json`, `.local/`, or generated tokens.
- Keep the backend bound to `127.0.0.1` by default.
- Preserve owner-token auth unless replacing it with a stronger local auth mechanism.
- Any adapter that can run code must be server-side allowlisted and audited.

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
