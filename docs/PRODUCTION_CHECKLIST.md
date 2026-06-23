# Production Checklist

## Install

1. Clone or unpack the repository on the owner MacBook.
2. Install dependencies:

   ```bash
   npm install
   ```

3. Initialize local ignored files:

   ```bash
   npm run init:local
   ```

4. Keep `.env.local`, `config/hosts.local.json`, `config/ssh-keys.local.json`, and `.local/` off Git remotes and out of chat or ticket systems.

## Configure

1. Confirm `.env.local` keeps the default local bind:

   ```dotenv
   CODEX_MUX_HOST=127.0.0.1
   CODEX_MUX_ALLOW_NON_LOOPBACK=false
   ```

2. Review local limits:

   ```dotenv
   CODEX_MUX_MAX_SESSIONS=8
   CODEX_MUX_MAX_SESSIONS_PER_HOST=4
   CODEX_MUX_IDLE_TIMEOUT_MS=7200000
   CODEX_MUX_MAX_INPUT_BYTES=16384
   ```

3. Run:

   ```bash
   npm run doctor
   ```

## Build

Run:

```bash
npm run typecheck
npm run test
npm run build
npm run smoke
```

`npm run smoke` starts the compiled backend on a temporary loopback port and verifies `/healthz`, unauthenticated `/api/hosts`, and authenticated `/api/hosts`.

## Start

Run:

```bash
npm run start:prod
```

Open:

```text
http://127.0.0.1:4321
```

Unlock with the owner token from `.env.local`.

## LaunchAgent

Install and start:

```bash
npm run build
npm run launch-agent:install
```

Check:

```bash
launchctl print gui/$(id -u)/com.codex-mux.local
```

Restart:

```bash
launchctl kickstart -k gui/$(id -u)/com.codex-mux.local
```

Stop:

```bash
launchctl bootout gui/$(id -u) ~/Library/LaunchAgents/com.codex-mux.local.plist
```

Uninstall:

```bash
npm run launch-agent:uninstall
```

Logs are under `.local/logs/`.

## Add SSH Host

1. Choose one setup mode:
   - Managed key vault: import a private key into `.local/ssh-keys`, then create a structured saved host.
   - OpenSSH alias: add a `~/.ssh/config` alias and save only that alias in codex-mux.
2. Verify SSH manually. For managed keys, verify the equivalent command first:

   ```bash
   ssh -i ssh-key-2026-01-02.key opc@203.0.113.10
   ```

   For aliases:

   ```bash
   ssh <alias>
   ```

3. On the remote host, verify:

   ```bash
   tmux -V
   command -v codex
   codex --version
   ```

4. Authenticate Codex as the remote Unix user:

   ```bash
   codex
   ```

5. Add the host from the web UI or CLI:

   ```bash
   npm run ssh-key:import -- --label "OCI key 2026-01-02" --file ~/Downloads/ssh-key-2026-01-02.key
   npm run host:add -- --label "OCI Codex Host" --host 203.0.113.10 --user opc --port 22 --key oci-key-2026-01-02 --cwd /home/opc --allowed-cwd /home/opc --allowed-cwd /home/opc/projects --allowed-cwd /home/opc/Projects --codex-command codex
   ```

   The cwd values are paths on the remote host, not paths on the Mac running codex-mux.

   Alias mode can be configured in the web UI or `config/hosts.local.json` with:

   - `id`
   - `label`
   - `sshAlias`
   - absolute `defaultCwd`
   - smallest practical absolute `allowedCwds`
   - `codexCommand`
   - `enabled`
   - `adapter`

## Test SSH Host

With the backend running:

```bash
TOKEN=$(awk -F= '/^CODEX_MUX_OWNER_TOKEN=/{print $2}' .env.local)
curl -fsS -X POST -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  --data '{"cwd":"/absolute/project/path"}' \
  "http://127.0.0.1:4321/api/hosts/<hostId>/test"
```

The diagnostic must pass before relying on the host for production work.

## Start Codex Session

1. Open `http://127.0.0.1:4321`.
2. Unlock with the owner token.
3. Select the allowlisted host ID.
4. Use a cwd under the configured `allowedCwds`.
5. Start the session.
6. Use Detach to leave tmux running; use Kill only when terminating the managed tmux session is intended.

## Troubleshoot

- Frontend missing: run `npm run build`.
- Cannot unlock: rotate or re-copy `CODEX_MUX_OWNER_TOKEN` from `.env.local`.
- Socket disconnected: verify `npm run start:prod` or LaunchAgent status.
- SSH fails: run the equivalent `ssh` command from Terminal, then the host diagnostic endpoint.
- Stale sessions: run `npm run sessions -- list`, attach to recover, or clean old local rows after checking remote `tmux ls`.
- LaunchAgent exits: inspect `.local/logs/launch-agent.err.log`.

## Update And Rollback

Before updating:

```bash
npm run typecheck
npm run test
npm run build
npm run smoke
```

Back up local metadata if needed:

```bash
cp .local/state/codex-mux.sqlite .local/state/codex-mux.sqlite.backup
cp .local/audit/audit.jsonl .local/audit/audit.jsonl.backup
tar -czf .local/ssh-keys.backup.tgz .local/ssh-keys config/ssh-keys.local.json
```

To roll back code, stop codex-mux, check out the known good revision, run `npm install` if dependencies changed, run `npm run build`, then restart. Rolling back local SQLite schema may require restoring the backup from before the update.
