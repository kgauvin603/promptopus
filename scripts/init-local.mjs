#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const root = process.cwd();
const envPath = path.join(root, ".env.local");
const hostsPath = path.join(root, "config", "hosts.local.json");
const hostsExample = path.join(root, "config", "hosts.example.json");
const localDirs = [".local", ".local/audit"];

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
    "CODEX_MUX_PUBLIC_ORIGIN=http://127.0.0.1:5173",
    `CODEX_MUX_OWNER_TOKEN=${token}`,
    "CODEX_MUX_HOSTS_FILE=./config/hosts.local.json",
    "CODEX_MUX_AUDIT_LOG=./.local/audit/audit.jsonl",
    "CODEX_MUX_DB_FILE=./.local/codex-mux.sqlite",
    "CODEX_MUX_SSH_BATCH_MODE=true",
    "CODEX_MUX_ALLOW_NON_LOOPBACK=false",
    "CODEX_MUX_MAX_SESSIONS=8",
    "CODEX_MUX_MAX_INPUT_BYTES=16384",
    "NODE_ENV=development",
    ""
  ].join("\n");
  fs.writeFileSync(envPath, env, { encoding: "utf8", mode: 0o600 });
}

if (!fs.existsSync(hostsPath)) {
  fs.copyFileSync(hostsExample, hostsPath);
  fs.chmodSync(hostsPath, 0o600);
}

console.log("codex-mux local files are ready.");
console.log(`Owner token: ${token}`);
console.log("Paste this token into the web UI. It is stored in .env.local, which is gitignored.");
