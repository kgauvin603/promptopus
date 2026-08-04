# Prompt and Decision Index

This is a compact index of the major implementation prompts and decisions from the project conversation.

1. **Oracle Redwood Shores-inspired restyle**
   - Replace the dark shell with warm neutral surfaces, white cards, Redwood red actions, green states, and dark terminal panes.
   - Fix overlapping text and responsive wrapping.

2. **Promptopus branding**
   - Rename the visible application from codex-mux to Promptopus.
   - Add mascot to header, favicon, Apple touch icon, and manifest.
   - Preserve risky internal compatibility identifiers.

3. **Disable Codex pet and animations**
   - Off by default for Promptopus-launched sessions and fresh installs.
   - Preserve unrelated user configuration and allow opt-in.

4. **Bound terminal output height**
   - Internal terminal scrolling instead of indefinitely tall pages.
   - Keep controls reachable and preserve terminal behavior.

5. **Top-align Hosts and SSH Keys**
   - Remove large blank space caused by bottom-aligned/flexible layout.
   - Align management panels with Resume Memory.

6. **Keep six-session grid**
   - User explicitly preferred all six sessions visible and interactive.
   - Do not replace with a single-active-session tab layout.

7. **Automatic terminal refit**
   - Refit all visible terminals after session add/remove/attach/detach/collapse/expand/fullscreen/resize/reconnect.
   - Use ResizeObserver and PTY resize deduplication.

8. **Usage dashboard**
   - Per-session Context percentage.
   - Per-session completed Turns count.
   - Global Account Usage reporting only.
   - No limits, quota, or rate-limit messaging.

9. **Structured App Server telemetry**
   - Use structured events rather than terminal scraping.
   - Map each Promptopus session to the exact App Server and Codex thread.
   - Local sessions first, secure SSH tunneling later.

10. **Current telemetry fix**
    - Resolve invalid 100% context and zero turn count after completed prompts.
    - Verify thread mapping, installed payload fields, context formula, deduplication, and unavailable fallbacks.
