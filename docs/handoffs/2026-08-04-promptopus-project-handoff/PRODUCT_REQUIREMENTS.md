# Product Requirements and Non-Negotiable Decisions

## Product identity

- Public name: **Promptopus**.
- Repository/internal compatibility name may remain `codex-mux`.
- Include the Promptopus mascot in the app header and browser favicon.
- Use Oracle Redwood Shores-inspired visual styling: warm neutral surfaces, Redwood red accents, dark terminals, compact status pills, restrained borders, and clear hierarchy.
- Do not imply official Oracle endorsement or affiliation in public copy.

## Security and deployment

- Local-first and loopback-bound by default.
- Do not expose Promptopus, App Server endpoints, authentication tokens, SSH credentials, or local PTYs publicly.
- Keep secrets out of logs, browser payloads, screenshots, handoff files, and Git.
- Preserve existing approval, sandbox, authentication, and SSH behavior.

## Session grid

- Keep up to six sessions visible and interactive.
- Do not replace the grid with a one-terminal-only design unless the user later requests it.
- Every session card must remain readable and responsive.
- Controls must wrap rather than overlap or disappear.
- Long CWD, tmux, thread, and resume values should truncate or wrap safely with accessible full values.

## Terminal behavior

- Use bounded terminal heights with internal scrolling.
- Preserve scrollback, keyboard input, selection, copy/paste, cursor placement, fullscreen, detach, resume, and PTY dimensions.
- After any grid mutation, automatically refit affected visible terminals.
- Do not recreate terminals or clear buffers merely to force a redraw.
- Hidden or zero-sized terminals should not be fit until measurable.

Grid mutations include:

- session add or restore;
- attach or detach;
- delete or kill;
- collapse or expand;
- fullscreen enter or exit;
- browser resize;
- socket reconnect;
- side-panel layout change.

## Codex pet and animation defaults

- Codex terminal pet: off by default in Promptopus.
- Codex TUI animations: off by default in Promptopus.
- Do not unexpectedly alter Codex launched outside Promptopus.
- Support opt-in settings for advanced users.

## Dashboard metrics

### Per session

```text
Context  <percentage or Unavailable>
Turns    <completed count or Unavailable>
```

### Global dashboard

```text
Account usage  <consumption report or Unavailable>
```

Rules:

- Use structured telemetry only.
- Do not parse terminal-rendered text when structured telemetry is available.
- Do not estimate unavailable values.
- Account usage is reporting only.
- Do not display rate limits, quota remaining, limit windows, upgrade messages, or enforcement warnings.
- Context warnings may be shown because context fullness affects the current session.
- Turns count completed prompt-response exchanges exactly once.
- Deduplicate by stable thread and turn IDs.
- Metrics fail independently and should have stale/unavailable states.

## Telemetry failure behavior

- Telemetry must never prevent a terminal session from starting or remaining interactive.
- A failed collector must not kill Codex or tmux.
- Before valid telemetry arrives, display `Unavailable`; do not fabricate zero or 100% values.
- Keep a concise diagnostics reason such as:
  - App Server disconnected
  - collector not initialized
  - thread not mapped
  - thread mismatch
  - waiting for first event
  - telemetry active

## Public repository readiness

The GitHub repository should include:

- `README.md` as the primary setup guide.
- Universal installation/bootstrap path.
- Prerequisites and startup/stop commands.
- `.env.example` with safe defaults.
- Upgrade and troubleshooting guidance.
- No generated secrets, local host inventories, private keys, tokens, or machine-specific paths committed unintentionally.
