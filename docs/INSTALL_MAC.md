# Install codex-mux on macOS

This guide sets up codex-mux for local-only MacBook use.

Do not expose codex-mux publicly. It can drive local and remote Codex sessions
and should stay bound to `127.0.0.1`.

## Prerequisites

- macOS
- Git
- Homebrew recommended
- Node.js LTS and npm
- tmux
- Codex CLI
- Xcode Command Line Tools

Install common dependencies:

```bash
brew install node tmux git
```

Install Xcode Command Line Tools if needed:

```bash
xcode-select --install
```

Install Codex CLI:

```bash
curl -fsSL https://chatgpt.com/codex/install.sh | sh
```

Run Codex once and authenticate:

```bash
codex
```

## Clone the repo

```bash
mkdir -p /Users/you/Projects
cd /Users/you/Projects
git clone https://github.com/kgauvin603/promptopus.git
cd promptopus
```

## App setup

```bash
npm install
npm run init:local
npm run doctor
npm run typecheck
npm run build
```

`npm run init:local` creates ignored local files such as `.env.local`,
`config/hosts.local.json`, `config/ssh-keys.local.json`, and `.local/`.

Promptopus-managed Codex launches disable Codex TUI animations and the terminal
assistant by default using CLI config overrides. `init:local` writes these
defaults for new installs:

```dotenv
CODEX_MUX_CODEX_TUI_ANIMATIONS=false
CODEX_MUX_CODEX_TUI_PET=disabled
```

To opt back into your normal Codex TUI preferences, set either value to
`inherit` in `.env.local`, then restart Promptopus.

## Start, open, stop

Start:

```bash
npm run local:start
```

Open:

```text
http://127.0.0.1:4321
```

Stop:

```bash
npm run local:stop
```

Save active Codex sessions before stopping:

```bash
npm run local:save-stop
```

Show status:

```bash
npm run local:status
```

## Add a local Mac project

```bash
npm run local-project:add -- \
  --label "My App local" \
  --path /Users/you/Projects/MyApp \
  --codex-command codex
```

Then open the app, choose `My App local`, set cwd to
`/Users/you/Projects/MyApp`, enter a stable name such as `my-app`, and start the
session.

Local project sessions do not use SSH. They run local `tmux` and local Codex as
your macOS user.

For long prompts, use the session card's `Send prompt` button instead of pasting directly into the terminal. It shows approximate token counts, warns at configurable thresholds, and chunks the prompt through the backend. For local Mac project sessions, `Save to project and send reference` saves the full prompt under `.codex/specifications/` inside the selected project and sends Codex a short reference instruction instead.

## Add a remote SSH host

Import an SSH key:

```bash
npm run ssh-key:import -- \
  --label "My remote key" \
  --file ~/Downloads/my-ssh-key.key
```

Add the host:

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

Prepare the remote host:

```bash
ssh -i ~/Downloads/my-ssh-key.key opc@203.0.113.10
command -v tmux && tmux -V
command -v codex && codex --version
test -d /home/opc/projects/my-repo
```

If Codex is not authenticated on the remote host, run:

```bash
codex
```

## Import an external Codex resume ID

Use this for a Codex session started outside codex-mux:

```bash
npm run resume:import -- \
  --target my-app-local \
  --cwd /Users/you/Projects/MyApp \
  --name my-app \
  --session-id 00000000-0000-0000-0000-000000000000
```

The resume ID is bound to target + cwd + session name.

## Update codex-mux

```bash
npm run local:stop
git pull
npm install
npm run build
npm run local:start
```

## Troubleshooting

### node-pty rebuild

```bash
xcode-select --install
npm rebuild node-pty
node -e "require('node-pty'); console.log('node-pty ok')"
```

### tmux not found

```bash
brew install tmux
command -v tmux
tmux -V
npm run doctor
```

If codex-mux starts from a LaunchAgent or `local:start`, set
`CODEX_MUX_LOCAL_PATH_EXTRA` in `.env.local` if your tools live outside common
paths.

### codex not found

```bash
curl -fsSL https://chatgpt.com/codex/install.sh | sh
command -v codex
codex --version
codex
```

### Remote SSH timeout

Check the remote public IP, instance state, route table, firewall, security
list, NSG, VPN, and local network. From the Mac:

```bash
nc -vz -G 8 203.0.113.10 22
ssh -vvv -o ConnectTimeout=10 -o IdentitiesOnly=yes -i ~/Downloads/my-ssh-key.key opc@203.0.113.10
```

### Remote tmux missing

Install tmux on the remote host:

```bash
sudo dnf install -y tmux
sudo yum install -y tmux
sudo apt update && sudo apt install -y tmux
```

### Remote Codex missing

Install and authenticate Codex on the remote host:

```bash
curl -fsSL https://chatgpt.com/codex/install.sh | sh
codex
```

### Owner token copy

The owner token is in `.env.local`. Do not commit it or paste it into public
places. If needed, stop codex-mux, rotate the token in `.env.local`, and restart.

### Port 4321 already in use

```bash
npm run local:status
npm run local:stop
```

If another app needs the port, change `CODEX_MUX_PORT` and
`CODEX_MUX_PUBLIC_ORIGIN` in `.env.local`, then restart.

# Session telemetry

New local and SSH Codex sessions attempt structured tracing, turn counting, and token/context counting by default after installation or upgrade. Missing settings mean enabled; `true`/`1` enable and `false`/`0` disable each setting. Invalid boolean values warn and fall back to enabled. The optional settings are `PROMPTOPUS_TELEMETRY_ENABLED`, `PROMPTOPUS_TRACING_ENABLED`, `PROMPTOPUS_TURN_COUNT_ENABLED`, and `PROMPTOPUS_TOKEN_COUNT_ENABLED`. Trace files rotate at `PROMPTOPUS_TRACE_MAX_MB=10` and expire after `PROMPTOPUS_TRACE_RETENTION_DAYS=7` under `.local/traces`.

Older `.env.local` files do not need migration. If they explicitly contain `PROMPTOPUS_LOCAL_APP_SERVER_TELEMETRY=false`, remove that legacy opt-out or set it to `true` to use default-on telemetry. Existing running sessions are left alone; recreate a legacy session to instrument it.
