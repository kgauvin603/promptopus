#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const root = findRepoRoot(process.cwd());
const checks = [];
const hostsFile = resolveHostsFile();
const hostInspection = inspectHostsFile(hostsFile);
const requiresSshTooling = hostInspection.requiresSshTooling;

function check(name, fn, required = true) {
  try {
    const detail = fn();
    checks.push({ name, status: "OK", detail });
  } catch (error) {
    checks.push({
      name,
      status: required ? "FAIL" : "WARN",
      detail: error instanceof Error ? error.message : String(error)
    });
  }
}

function command(name, args = ["--version"]) {
  return execFileSync(name, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim().split("\n")[0];
}

function resolveHostsFile() {
  const envPath = path.join(root, ".env.local");
  if (!fs.existsSync(envPath)) return path.join(root, "config", "hosts.local.json");

  const match = fs.readFileSync(envPath, "utf8").match(/^CODEX_MUX_HOSTS_FILE=(.+)$/m);
  const configured = match?.[1]?.trim();
  return path.resolve(root, configured || "./config/hosts.local.json");
}

function findRepoRoot(start) {
  let current = path.resolve(start);
  while (true) {
    const packageJsonPath = path.join(current, "package.json");
    if (fs.existsSync(packageJsonPath)) {
      try {
        const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, "utf8"));
        if (packageJson?.name === "codex-mux") return current;
      } catch {
        // Keep walking upward.
      }
    }

    const parent = path.dirname(current);
    if (parent === current) return path.resolve(start);
    current = parent;
  }
}

function inspectHostsFile(file) {
  if (!fs.existsSync(file)) return { requiresSshTooling: true };

  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    const hosts = Array.isArray(parsed.hosts) ? parsed.hosts : [];
    return {
      requiresSshTooling: hosts.some((host) => host?.enabled !== false && (host?.adapter ?? "ssh-tmux-codex") !== "mock")
    };
  } catch (error) {
    return {
      requiresSshTooling: true,
      error: error instanceof Error ? error.message : String(error)
    };
  }
}

check("Node.js", () => command("node"));
check("npm", () => command("npm"));
check("ssh", () => command("ssh", ["-V"]), requiresSshTooling);
check("tmux", () => command("tmux", ["-V"]), requiresSshTooling);
check("codex", () => command("codex", ["--version"]), requiresSshTooling);
check(".env.local", () => {
  if (!fs.existsSync(path.join(root, ".env.local"))) throw new Error("missing; run npm run init:local");
  return "found";
});
check("hosts file", () => {
  if (!fs.existsSync(hostsFile)) throw new Error("missing; run npm run init:local");
  if (hostInspection.error) throw new Error(hostInspection.error);
  return path.relative(root, hostsFile) || hostsFile;
});

let hasFailure = false;
for (const item of checks) {
  console.log(`${item.status.padEnd(5)} ${item.name}: ${item.detail}`);
  if (item.status === "FAIL") hasFailure = true;
}

if (hasFailure) process.exitCode = 1;
