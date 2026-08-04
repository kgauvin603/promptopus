# Current State

## Product state

Promptopus is a local-first browser workbench for managing multiple Codex, SSH, and tmux sessions. The application is intended to keep as many as six terminal sessions visible and interactive at once.

The public branding is **Promptopus**. Internal repository, package, tmux, socket, and persisted compatibility identifiers may remain `codex-mux` where renaming would be risky.

## Styling and interface

Implemented or requested interface direction:

- Oracle Redwood Shores-inspired visual styling.
- Warm neutral page background and white surfaces.
- Redwood red accents for primary and destructive actions.
- Dark navy-charcoal terminal panes.
- Promptopus octopus mascot in the header and browser favicon.
- Compact status pills and responsive action toolbars.
- The obsolete visible subtitle `LOCAL-ONLY PRIVILEGED INFRASTRUCTURE` was requested to be removed while preserving local-only security behavior.

## Session behavior

The current preferred design is the multi-session grid, not a single-active-session tab layout.

Requirements:

- Up to six sessions remain visible and interactive.
- Terminal panes have bounded heights and internal scrollback.
- Adding, removing, attaching, detaching, collapsing, expanding, or fullscreening a session must refit every affected terminal.
- Terminal refits must preserve the terminal instance, scrollback, input, and PTY association.
- A `ResizeObserver` and centralized layout refresh are the preferred mechanism.

## Usage dashboard implementation report

A previous implementation report stated:

- Installed Codex CLI: `0.144.4`
- Verified structured interfaces:
  - `thread/tokenUsage/updated`
  - `turn/completed`
  - `account/usage/read`
- Global Account Usage was implemented with a Refresh action.
- Session cards received Context and Turns UI.
- Stable thread-ID storage and turn-ID deduplication were added.
- Stale and unavailable states were added.
- Validation at that point reported:
  - Typecheck passed
  - Lint passed
  - 138 tests passed
  - Build passed
  - Doctor passed

Treat those results as historical. Rerun all checks after current changes.

## Telemetry architecture discovered

The implementation work concluded that a Promptopus-managed interactive Codex terminal needs to use its own loopback-only Codex App Server, with the interactive TUI connecting through the installed Codex remote mode. Promptopus then needs a second structured client connected to the same App Server and thread.

Preparatory changes reported as completed:

- Corrected the global account adapter to perform the mandatory `initialize` then `initialized` handshake.
- Added persisted-facing telemetry mapping state to session metadata.
- Added structured-event thread mapping support.
- Restored mappings become disconnected/stale until reattached.

Work previously reported as incomplete:

- Per-session App Server launch and lifecycle.
- Collector connection, subscription, and reconnect.
- Local tmux adapter lifecycle integration.
- Secure SSH loopback tunnels and remote lifecycle integration.
- Local, SSH, and six-session telemetry validation.

## Latest observed defect

The latest screenshot shows two connected local session cards with:

```text
Context: 100% used
Turns: 0
```

A fresh test session had completed exactly one prompt, yet Turns remained zero. The interactive terminal stayed connected and usable.

This proves that the dashboard is rendering, but the per-session telemetry is not yet trustworthy.

Current diagnostic hypotheses to verify against the installed Codex `0.144.4` protocol and source:

1. The structured collector may not be attached to the exact same App Server endpoint and Codex thread as the interactive TUI.
2. Events may be rejected or routed to the wrong Promptopus session because the stored thread mapping is stale or inferred incorrectly.
3. Context fullness may be calculated from cumulative thread usage instead of the current context occupancy field.
4. Missing or invalid telemetry may be incorrectly converted to `100%` instead of `Unavailable`.
5. `turn/completed` may not be reaching the collector, may have a payload mismatch, or may fail thread-ID matching/deduplication.

The exact context formula and payload field must be verified locally before changing it. Do not rely on assumptions from prior prompts.

## Latest work in progress

At the time of this handoff, Codex was running the most recent focused telemetry-fix prompt. Before doing more work:

1. Let that run finish.
2. Read its final report.
3. Inspect `git status`, `git diff`, and changed tests.
4. Start Promptopus and run the acceptance test in `VALIDATION_CHECKLIST.md`.
