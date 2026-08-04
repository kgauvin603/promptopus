# Technical Decisions and Architecture Notes

## Observed application structure

A previous implementation run identified the frontend as a Vite React application. Static assets used by the web app were placed under:

```text
apps/web/public/
```

The repository also had a root-level `public/` directory at one point. Inspect the current tree and follow the active Vite configuration rather than assuming both locations are required.

## Runtime commands

Observed scripts:

```bash
npm run doctor
npm run local:start
npm run local:stop
```

Use `npm run` to inspect the current authoritative script list.

## Terminal refit design

Preferred implementation characteristics:

- One terminal registry keyed by stable Promptopus session ID.
- One `ResizeObserver` per mounted terminal container.
- Fit scheduled through `requestAnimationFrame` after non-zero dimensions are available.
- Central function such as `refreshTerminalLayouts(reason)` after grid mutations.
- Deduplicate identical container dimensions and PTY row/column updates.
- Preserve scroll position and avoid force-scrolling users who are reviewing history.
- Cleanly remove observers and socket listeners on unmount.

## Telemetry data model

Persist a stable relationship between:

```text
Promptopus session ID
  -> target/host
  -> tmux session
  -> per-session App Server endpoint
  -> Codex thread ID
  -> telemetry state
```

Do not infer thread ownership from card order, CWD, session name, tmux name, or the most recently active thread.

Events must be accepted only when the event thread ID exactly matches the session's mapped Codex thread ID.

## App Server lifecycle

The direction verified during implementation was:

1. Launch a loopback-only Codex App Server for the managed session.
2. Launch or resume the interactive Codex TUI against that server using the supported installed Codex remote mechanism.
3. Connect a separate Promptopus structured client to the same server.
4. Complete `initialize` followed by `initialized`.
5. Obtain or resume the exact thread.
6. Subscribe to structured usage and turn events.
7. Route events to the mapped Promptopus session.
8. Mark values stale and reconnect after collector disconnect.
9. Stop managed telemetry processes only when the session is permanently killed/deleted, not merely when a browser disconnects.

Telemetry failure must be isolated from the TUI.

## Local versus SSH

### Local sessions

Implement and validate local tmux telemetry first.

- Bind endpoints to loopback only.
- Allocate distinct ports or local transports safely.
- Preserve mapping across detach/resume and Promptopus socket reconnect.
- Existing sessions created before telemetry integration may require recreation; document that behavior if unavoidable.

### SSH sessions

Remote support is a separate phase.

- Launch or connect to App Server on the remote host.
- Bind remote App Server to remote loopback only.
- Carry the structured connection through a secure SSH tunnel using the existing host/key model.
- Never expose the remote App Server publicly.
- Integrate tunnel lifecycle with tmux/session lifecycle and reconnect behavior.

## Context calculation warning

The latest defect suggests the wrong token field or formula may be used. Verify the installed Codex `0.144.4` generated schema and implementation before modifying the calculation.

Specific checks:

- Distinguish cumulative thread usage from current context occupancy.
- Determine which payload member represents the active context at the time of the event.
- Verify whether the installed CLI subtracts a reserved baseline from the model context window and used tokens.
- Treat missing, zero, invalid, mismatched, or stale telemetry as unavailable.
- Never clamp an invalid value into a misleading `100%` display.

## Turn counting

A turn is one completed user prompt and Codex response.

- Count only structured completed-turn events that belong to the mapped thread.
- Deduplicate with a stable key such as `threadId:turnId`.
- Do not increment for streaming output, tools, status messages, terminal events, reconnects, interrupted responses, or replayed duplicates.
- Persist enough deduplication state to avoid double counting after reconnect or resume.
- Document how failed/interrupted responses are treated.

## Account usage

- Fetch globally through the backend.
- Complete the required App Server handshake.
- Do not expose raw authenticated responses to the browser.
- Do not call or display rate-limit/quota reporting for this feature.
- Refresh on startup, reconnect, manual request, and a bounded interval.
- Deduplicate concurrent refresh requests.

## Version handling

The installed version reported during implementation was:

```text
codex-cli 0.144.4
```

Always verify the currently installed version and its schema at implementation time. Keep raw protocol handling behind an adapter so upgrades do not spread version-specific logic across UI components.

Official App Server documentation referenced during the work:

```text
https://developers.openai.com/codex/app-server/
```
