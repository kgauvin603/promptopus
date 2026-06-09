You are implementing inside an existing app directory on macOS.

Inspect and modify only the current application directory.

First run:
- pwd
- git status --short
- find . -maxdepth 4 -type f | sort | sed 's#^./##' | head -300
- cat package.json
- cat README.md
- cat SECURITY.md
- cat ARCHITECTURE.md

Goal:
Turn codex-mux from a dev scaffold into a production-grade local MacBook app that can run reliably for one owner on 127.0.0.1.

Requirements:
1. Production serve mode
- Add a production build flow where the React app is built and served by the backend from apps/web/dist.
- Add npm scripts:
  - build
  - typecheck
  - start
  - start:prod
  - doctor
  - init:local
- Ensure start:prod runs the compiled backend and serves the compiled frontend.
- Ensure dev mode still works.

2. Environment/config validation
- Harden env loading so .env.local is found from the repo root even when running from workspace subdirectories.
- Validate required env vars with helpful errors.
- Print a clear startup summary:
  - bind host
  - port
  - public origin
  - hosts file path
  - production/development mode
- Never print the owner token during normal server startup.

3. Mac LaunchAgent support
- Add scripts/install-launch-agent.mjs and scripts/uninstall-launch-agent.mjs.
- Generate a per-user LaunchAgent plist under ~/Library/LaunchAgents.
- Bind only to 127.0.0.1.
- Write logs under .local/logs.
- Document how to install, start, stop, restart, and uninstall the LaunchAgent.
- Do not require sudo.

4. Local-only safety
- Refuse to start if CODEX_MUX_HOST is 0.0.0.0 unless CODEX_MUX_ALLOW_NON_LOOPBACK=true is explicitly set.
- If non-loopback is enabled, print a large warning.
- Keep the default as 127.0.0.1.

5. Documentation
- Update README.md with:
  - dev mode startup
  - production build/start
  - LaunchAgent install/uninstall
  - log locations
  - troubleshooting
- Update SECURITY.md with local-only assumptions.

Validation:
Run:
- npm run typecheck
- npm run build
- npm run start:prod if possible, then verify /healthz with curl

Output contract:
Return changed files, commands run, validation results, and any remaining blockers.
