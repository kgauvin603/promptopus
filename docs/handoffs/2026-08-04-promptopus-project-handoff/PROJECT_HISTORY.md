# Project History

## 1. Original codex-mux application

The project began as `codex-mux`, a local-only browser interface for managing privileged terminal infrastructure. Its core purpose was to coordinate Codex, SSH, and tmux sessions across local projects and remote hosts.

Important operational goals established early:

- Keep sessions persistent across browser reconnects and laptop restarts where possible.
- Support local and remote project targets.
- Use tmux to maintain long-running sessions.
- Provide detach, resume, pause, clear, copy, fullscreen, delete, and kill controls.
- Provide a universal installer so another user can clone the Git repository and set up the application without repeating manual troubleshooting.

## 2. Oracle Redwood Shores-inspired redesign

The original dark application shell had overlapping labels, crowded controls, and weak visual hierarchy. A new visual concept was approved with:

- Warm off-white application background.
- White cards and restrained borders.
- Redwood red action accents.
- Green connected/success states.
- Dark terminal surfaces.
- Better spacing, wrapping, and responsive behavior.

The approved visual reference is included as `references/02-approved-redwood-mockup.png`.

The application must remain practical and dense enough for terminal work. The styling is described as Oracle Redwood Shores-inspired, not as an official Oracle product or an implementation of an official proprietary design package.

## 3. Rename to Promptopus

Several names were considered. An octopus best represented one controller coordinating many simultaneous session "arms." The selected product name became **Promptopus**.

The mascot concept:

- Friendly red octopus.
- Terminal prompt symbol.
- Lock/security symbol.
- Shield detail.
- Suitable for the app header, browser favicon, and public repository branding.

The icon and favicon pack are included under `assets/`.

Branding decision:

- User-facing product name: Promptopus.
- Internal compatibility identifiers may remain `codex-mux`.
- Do not rename repository folders, package names, socket event names, tmux prefixes, configuration keys, or persisted identifiers without confirming compatibility.

## 4. Header and management-layout cleanup

The visible subtitle `LOCAL-ONLY PRIVILEGED INFRASTRUCTURE` was considered unnecessary after the Promptopus brand was established and was requested to be removed.

Hosts and SSH Keys panels had a large blank vertical area because content was being pushed toward the bottom of the column. The requested fix was natural top-down flow, aligned with Resume Memory, using flex/grid containers with `align-content: start`, `justify-content: flex-start`, and no artificial viewport-sized section heights.

## 5. Terminal height and navigation

Terminal output panes initially grew extremely tall, pushing controls far down the page. The requirement became:

- Bound each terminal pane to a responsive viewport-relative height.
- Keep scrollback inside the terminal.
- Keep session controls reachable.
- Ensure all grid/flex ancestors use `min-height: 0` where necessary.
- Preserve xterm or equivalent terminal selection, input, copy/paste, and PTY resizing.

## 6. Six-session dashboard decision

A single-active-session tab design was briefly proposed after a crowded three-column screenshot. The user subsequently confirmed that the six-session grid was acceptable and preferred all sessions to remain visible and interactive.

The actual issue was identified as terminal rendering after layout changes:

- Adding a session changes every card size.
- Existing terminal renderers may retain stale rows and columns.
- Text becomes blank, clipped, or hidden until fullscreen or browser resize forces a fit.

The required solution is automatic terminal refitting, not reducing the number of visible sessions.

## 7. Codex terminal pet and animations

A small Codex assistant/pet appeared inside the terminal and moved as output changed. It was considered distracting.

Requirements established:

- Disable terminal animations by default for Promptopus-launched Codex sessions.
- Keep the terminal pet off by default.
- Apply the behavior for fresh clones, installer runs, upgrades, new sessions, and resumed sessions.
- Prefer Promptopus-specific configuration or launch overrides rather than destructively editing a user's global Codex configuration.
- Allow an advanced user to opt back in.
- Verify the installed Codex configuration schema before writing any pet-disable value.

## 8. Public GitHub release preparation

Promptopus was prepared for public GitHub use. The intended setup entry point is the repository `README.md`, containing prerequisites, installation, startup, configuration, and troubleshooting.

Public positioning:

> Promptopus is a local-first Codex, SSH, and tmux workbench with an Oracle Redwood Shores-inspired interface.

## 9. Dashboard usage metrics

Three reporting metrics were requested:

1. **Context usage** per Codex session: how full the active context window is.
2. **Turns** per session: number of completed user-to-Codex exchanges.
3. **Account usage** globally: consumption reporting only.

Account usage must not display rate limits, remaining quota, warnings, upgrade prompts, or enforcement language.

A turn is defined as one completed prompt-response exchange. Streaming chunks, tool calls, file edits, terminal resize events, and reconnects are not separate turns.

## 10. Structured telemetry implementation

The installed Codex CLI was reported as `0.144.4`. The implementation verified structured App Server interfaces for token usage, completed turns, and account usage.

Global account reporting became available, but existing SSH/tmux terminal adapters did not naturally emit the structured events needed for per-session metrics.

The architecture moved toward:

- One loopback-only App Server per managed terminal session.
- Interactive Codex TUI attached to that server.
- A second Promptopus structured collector attached to the same server and thread.
- Durable mapping from Promptopus session ID to App Server endpoint and Codex thread ID.
- Future secure SSH tunneling for remote sessions.

## 11. Current telemetry debugging

The latest observed state still shows invalid `100%` context and zero turns after a completed prompt. The current task is to diagnose and fix thread association, structured-event routing, context calculation, and fallback behavior while preserving the interactive terminal grid.
