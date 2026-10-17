#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = findRepoRoot(process.cwd());
const envPath = path.join(root, ".env.local");
const hostsPath = path.join(root, "config", "hosts.local.json");
const hostsExample = path.join(root, "config", "hosts.example.json");
const keysPath = path.join(root, "config", "ssh-keys.local.json");
const keysExample = path.join(root, "config", "ssh-keys.example.json");
const localDirs = [".local", ".local/audit", ".local/logs", ".local/runtime", ".local/state", ".local/ssh-keys"];
const defaultProjectsRoot = path.join(os.homedir(), "Projects");

for (const dir of localDirs) fs.mkdirSync(path.join(root, dir), { recursive: true, mode: 0o700 });

let token = crypto.randomBytes(32).toString("base64url");
if (fs.existsSync(envPath)) {
  const existing = fs.readFileSync(envPath, "utf8").match(/^CODEX_MUX_OWNER_TOKEN=(.+)$/m)?.[1];
  if (existing) token = existing.trim();
}

if (!fs.existsSync(envPath)) {
  const env = [
    "CODEX_MUX_HOST=127.0.0.1",
    "CODEX_MUX_PORT=4321",
    "CODEX_MUX_PUBLIC_ORIGIN=http://127.0.0.1:4321",
    `CODEX_MUX_OWNER_TOKEN=${token}`,
    "CODEX_MUX_HOSTS_FILE=./config/hosts.local.json",
    "CODEX_MUX_SSH_KEYS_FILE=./config/ssh-keys.local.json",
    `CODEX_MUX_LOCAL_PROJECT_ROOTS=${defaultProjectsRoot}`,
    "CODEX_MUX_LOCAL_PATH_EXTRA=",
    "CODEX_MUX_AUDIT_LOG=./.local/audit/audit.jsonl",
    "CODEX_MUX_DB_FILE=./.local/state/codex-mux.sqlite",
    "CODEX_MUX_SSH_BATCH_MODE=true",
    "CODEX_MUX_ALLOW_PIPED_SSH_FALLBACK=false",
    "CODEX_MUX_ALLOW_NON_LOOPBACK=false",
    "CODEX_MUX_ENABLE_APP_SERVER=false",
    "CODEX_MUX_ENABLE_MOCK_HOST=false",
    "CODEX_MUX_MAX_LIVE_SESSIONS=6",
    "CODEX_MUX_MAX_SESSIONS=8",
    "CODEX_MUX_MAX_SESSIONS_PER_HOST=4",
    "CODEX_MUX_IDLE_TIMEOUT_MS=7200000",
    "CODEX_MUX_SAVE_CLOSE_TIMEOUT_MS=30000",
    "CODEX_MUX_MAX_INPUT_BYTES=16384",
    "CODEX_MUX_CODEX_TUI_ANIMATIONS=false",
    "CODEX_MUX_CODEX_TUI_PET=disabled",
    "PROMPTOPUS_TELEMETRY_ENABLED=true",
    "PROMPTOPUS_TRACING_ENABLED=true",
    "PROMPTOPUS_TURN_COUNT_ENABLED=true",
    "PROMPTOPUS_TOKEN_COUNT_ENABLED=true",
    "PROMPTOPUS_TRACE_MAX_MB=10",
    "PROMPTOPUS_TRACE_RETENTION_DAYS=7",
    "NODE_ENV=development",
    ""
  ].join("\n");
  fs.writeFileSync(envPath, env, { encoding: "utf8", mode: 0o600 });
}

if (!fs.existsSync(hostsPath)) {
  fs.copyFileSync(hostsExample, hostsPath);
  fs.chmodSync(hostsPath, 0o600);
}

if (!fs.existsSync(keysPath)) {
  fs.copyFileSync(keysExample, keysPath);
  fs.chmodSync(keysPath, 0o600);
}

console.log("codex-mux local files are ready.");
console.log(`Owner token: ${token}`);
console.log("Paste this token into the web UI. It is stored in .env.local, which is gitignored.");

function findRepoRoot(start) {
  let current = path.resolve(start);
  while (true) {
    const packageJsonPath = path.join(current, "package.json");
    if (fs.existsSync(packageJsonPath)) {
      try {
        const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, "utf8"));
        if (packageJson?.name === "promptopus") return current;
      } catch {
        // Keep walking upward.
      }
    }

    const parent = path.dirname(current);
    if (parent === current) return path.resolve(start);
    current = parent;
  }
}
