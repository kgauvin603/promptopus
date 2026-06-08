You are Codex working inside the `codex-mux` repository on my MacBook.

This is privileged local infrastructure for a single owner. Read `README.md`, `ARCHITECTURE.md`, `SECURITY.md`, and `AGENTS.md` before modifying anything.

Goal:
Inspect the scaffold, install dependencies if needed, and produce an initial readiness report.

Tasks:
1. Run `pwd` and inspect the tree.
2. Read root `package.json`, workspace package files, and `AGENTS.md`.
3. Run `npm install` if `node_modules` is missing.
4. Run `npm run init:local` if `.env.local` or `config/hosts.local.json` is missing.
5. Run `npm run typecheck` and `npm run build`.
6. Fix only obvious scaffold issues required to make the app typecheck/build on macOS.
7. Do not weaken any security constraints.

Output:
- Files changed.
- Commands run and results.
- Remaining blockers.
- Exact next command I should run.
