# Start Here: codex-mux on macOS

Repository: https://github.com/kgauvin603/promptopus

Tested assumption: codex-mux runs locally on your MacBook and binds to
`127.0.0.1` by default.

Security warning: codex-mux is privileged developer infrastructure. Do not
expose it to the public internet.

Read more:

- [README](../README.md)
- [macOS install guide](./INSTALL_MAC.md)
- [Security model](../SECURITY.md)
- [Project handoff archive (2026-08-04)](./handoffs/2026-08-04-promptopus-project-handoff/START_HERE.md) — historical product decisions, telemetry investigation notes, validation checklist, and visual references. Treat it as history; verify runtime and protocol details against the current code and installed Codex CLI.

## What is codex-mux?

codex-mux is a local-only browser workbench for running multiple Codex CLI
sessions. It can launch Codex against local Mac project folders or remote
SSH/tmux hosts, then show those sessions together in one terminal-first page.

## Who is it for?

It is for a single trusted developer who wants to run several Codex CLI sessions
from a MacBook without turning Codex into a network service.

## What it can do

- Run up to 6 live Codex terminal sessions by default.
- Start Codex in local Mac project directories without SSH.
- Start Codex on remote Linux hosts through SSH and tmux.
- Store saved hosts and managed SSH key metadata locally.
- Save and close Codex sessions, then resume by session name.
- Import an existing external Codex resume ID.
- Preserve local state across stop/start/reboot.

## Security model: local-only privileged infrastructure

codex-mux can drive local and remote shells. Treat it like a local bastion:

- Keep it bound to `127.0.0.1`.
- Do not expose it through a public reverse proxy.
- Protect `.env.local`, `.local/`, and `config/*.local.json`.
- Only allowlist project directories and remote cwd values you trust.
- Remember that Codex can inspect or edit files reachable by the local or remote
  user account running it.

## Quick install on macOS

Install prerequisites:

```bash
brew install node tmux git
xcode-select --install
curl -fsSL https://chatgpt.com/codex/install.sh | sh
codex
```

Clone and build:

```bash
git clone https://github.com/kgauvin603/promptopus.git
cd promptopus
npm install
npm run init:local
npm run doctor
npm run typecheck
npm run build
```

## First run

Start the local production server:

```bash
npm run local:start
```

Open:

```text
http://127.0.0.1:4321
```

Unlock with the owner token written to `.env.local` by `npm run init:local`.

## Add a local Mac project

```bash
npm run local-project:add -- \
  --label "My App local" \
  --path /Users/you/Projects/MyApp \
  --codex-command codex
```

Then open the browser, select `My App local`, use cwd
`/Users/you/Projects/MyApp`, enter a stable session name such as `my-app`, and
click `Start session`.

## Add a remote SSH host

Import a private key into the local managed key vault:

```bash
npm run ssh-key:import -- \
  --label "My remote key" \
  --file ~/Downloads/my-remote-key.key
```

Add a saved host:

```bash
npm run host:add -- \
  --label "My Remote Host" \
  --host 203.0.113.10 \
  --port 22 \
  --user opc \
  --key my-remote-key \
  --default-cwd /home/opc/projects/my-repo \
  --allowed-cwd /home/opc/projects/my-repo \
  --codex-command codex
```

On the remote host, verify `tmux`, `codex`, and the cwd before starting a
browser session.

## Import an external Codex resume ID

Use this for Codex sessions you started manually before codex-mux existed:

```bash
npm run resume:import -- \
  --target my-app-local \
  --cwd /Users/you/Projects/MyApp \
  --name my-app \
  --session-id 00000000-0000-0000-0000-000000000000
```

Resume memory is scoped to target + cwd + session name. It is not global.

## Daily start/stop

```bash
npm run local:start
npm run local:status
npm run local:stop
```

Use this when you intentionally want active Codex sessions to receive `/quit`
before stopping the local server:

```bash
npm run local:save-stop
```

## Troubleshooting quick hits

- `node-pty` fails: run `xcode-select --install`, then `npm rebuild node-pty`.
- `tmux not found`: run `brew install tmux`, then `npm run doctor`.
- `codex not found`: install Codex CLI and run `codex` once to authenticate.
- SSH timeout: check host public IP, route table, firewall, security list, NSG,
  VPN, and `nc -vz -G 8 203.0.113.10 22`.
- Remote tmux missing: install `tmux` on the remote host.
- Remote Codex missing: install and authenticate Codex on the remote host.
- Owner token problem: rerun or inspect `npm run init:local`; do not commit the
  token.
- Port 4321 in use: stop the old codex-mux process with `npm run local:stop`,
  or change `CODEX_MUX_PORT` in `.env.local`.

## Where to read more

- Full install guide: [INSTALL_MAC.md](./INSTALL_MAC.md)
- Security details: [SECURITY.md](../SECURITY.md)
- Architecture: [ARCHITECTURE.md](../ARCHITECTURE.md)
- Production checklist: [PRODUCTION_CHECKLIST.md](./PRODUCTION_CHECKLIST.md)
