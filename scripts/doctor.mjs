#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const root = findRepoRoot(process.cwd());
const checks = [];
const hostsFile = resolveHostsFile();
const keysFile = resolveKeysFile();
const hostInspection = inspectHostsFile(hostsFile);
const requiresSshTooling = hostInspection.requiresSshTooling;
const allowPipedSshFallback = isEnvFlagEnabled("CODEX_MUX_ALLOW_PIPED_SSH_FALLBACK");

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
  const resolved = resolveLocalExecutable(name);
  return execFileSync(resolved ?? name, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, PATH: localPathEnv() }
  }).trim().split("\n")[0];
}

function localTool(name, args = ["--version"]) {
  const resolved = resolveLocalExecutable(name);
  if (!resolved) {
    throw new Error(`not found; searched PATH entries: ${localSearchPaths().join(", ")}${localPathHint()}`);
  }
  return `${resolved} ${command(name, args)}`;
}

function localPathHint() {
  return `; /opt/homebrew/bin searched: ${localSearchPaths().includes("/opt/homebrew/bin") ? "yes" : "no"}; CODEX_MUX_LOCAL_PATH_EXTRA: ${localPathExtra() ? "set" : "not set"}`;
}

function firstDiagnosticLine(error) {
  const candidate = error ?? {};
  const output = [candidate.stderr, candidate.stdout, candidate.message]
    .filter((value) => typeof value === "string" && value.trim().length > 0)
    .join("\n");
  return output.split("\n").find((line) => line.trim().length > 0)?.trim() || String(error);
}

function probeNodePty() {
  const script = `
    const pty = require("node-pty");
    const term = pty.spawn("/bin/echo", ["codex-mux-pty-ok"], {
      name: "xterm-256color",
      cols: 80,
      rows: 24,
      cwd: process.cwd(),
      env: { ...process.env, TERM: "xterm-256color" }
    });
    let output = "";
    const timeout = setTimeout(() => {
      console.error("node-pty probe timed out");
      term.kill();
      process.exit(1);
    }, 2000);
    term.onData((data) => { output += data; });
    term.onExit((event) => {
      clearTimeout(timeout);
      if (event.exitCode !== 0 || !output.includes("codex-mux-pty-ok")) {
        console.error("node-pty probe exited without expected output");
        process.exit(1);
      }
      console.log("local PTY spawn works");
    });
  `;

  try {
    return execFileSync(process.execPath, ["-e", script], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 3000
    }).trim().split("\n")[0];
  } catch (error) {
    throw new Error(
      `${firstDiagnosticLine(error)}; production SSH sessions require node-pty for interactive resize support. ` +
      "Run npm rebuild node-pty, or set CODEX_MUX_ALLOW_PIPED_SSH_FALLBACK=true for degraded SSH without resize support."
    );
  }
}

function resolveHostsFile() {
  const envPath = path.join(root, ".env.local");
  if (!fs.existsSync(envPath)) return path.join(root, "config", "hosts.local.json");

  const match = fs.readFileSync(envPath, "utf8").match(/^CODEX_MUX_HOSTS_FILE=(.+)$/m);
  const configured = match?.[1]?.trim();
  return path.resolve(root, configured || "./config/hosts.local.json");
}

function resolveKeysFile() {
  const envPath = path.join(root, ".env.local");
  if (!fs.existsSync(envPath)) return path.join(root, "config", "ssh-keys.local.json");

  const match = fs.readFileSync(envPath, "utf8").match(/^CODEX_MUX_SSH_KEYS_FILE=(.+)$/m);
  const configured = match?.[1]?.trim();
  return path.resolve(root, configured || "./config/ssh-keys.local.json");
}

function envValue(name) {
  if (process.env[name] !== undefined) return process.env[name];
  const envPath = path.join(root, ".env.local");
  if (!fs.existsSync(envPath)) return undefined;

  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = fs.readFileSync(envPath, "utf8").match(new RegExp(`^${escaped}=(.+)$`, "m"));
  return match?.[1]?.trim();
}

function isEnvFlagEnabled(name) {
  const value = envValue(name)?.trim().toLowerCase();
  return value === "true" || value === "1";
}

function localPathExtra() {
  return envValue("CODEX_MUX_LOCAL_PATH_EXTRA") ?? "";
}

function codexTuiAnimations() {
  const value = envValue("CODEX_MUX_CODEX_TUI_ANIMATIONS") ?? "false";
  if (!["false", "true", "inherit"].includes(value)) {
    throw new Error("CODEX_MUX_CODEX_TUI_ANIMATIONS must be false, true, or inherit");
  }
  return value;
}

function codexTuiPet() {
  const value = envValue("CODEX_MUX_CODEX_TUI_PET") ?? "disabled";
  if (!/^(?:inherit|[A-Za-z0-9_.:-]{1,64})$/.test(value)) {
    throw new Error("CODEX_MUX_CODEX_TUI_PET must be inherit or a safe Codex pet id");
  }
  return value;
}

function localSearchPaths() {
  const candidates = [
    ...localPathExtra().split(":"),
    process.env.PATH ?? "",
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
    path.join(os.homedir(), ".local", "bin"),
    path.join(os.homedir(), "bin")
  ].flatMap((entry) => entry.split(":"));
  return [...new Set(candidates.map((entry) => entry.trim()).filter(Boolean))];
}

function localPathEnv() {
  return localSearchPaths().join(":");
}

function resolveLocalExecutable(nameOrPath) {
  if (nameOrPath.startsWith("/")) return isExecutable(nameOrPath) ? nameOrPath : null;
  for (const dir of localSearchPaths()) {
    const candidate = path.join(dir, nameOrPath);
    if (isExecutable(candidate)) return candidate;
  }
  return null;
}

function isExecutable(file) {
  try {
    const stats = fs.statSync(file);
    if (!stats.isFile()) return false;
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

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
check("tmux", () => localTool("tmux", ["-V"]), false);
check("codex", () => localTool("codex", ["--version"]), false);
check("Codex App Server", () => {
  const help = command("codex", ["app-server", "--help"]);
  const full = execFileSync(resolveLocalExecutable("codex") ?? "codex", ["app-server", "--help"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  if (!full.includes("--listen")) throw new Error("installed Codex lacks --listen");
  return `${help}; loopback WebSocket supported`;
}, false);
check("Codex remote TUI", () => {
  const full = execFileSync(resolveLocalExecutable("codex") ?? "codex", ["--help"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  if (!full.includes("--remote")) throw new Error("installed Codex lacks --remote");
  return "--remote available";
}, false);
check("telemetry defaults", () => {
  const names = ["PROMPTOPUS_TELEMETRY_ENABLED", "PROMPTOPUS_TRACING_ENABLED", "PROMPTOPUS_TURN_COUNT_ENABLED", "PROMPTOPUS_TOKEN_COUNT_ENABLED"];
  return names.map((name) => `${name}=${envValue(name) ?? "true (default)"}`).join(", ");
}, false);
check("trace directory", () => {
  const dir = path.join(root, ".local", "traces");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.accessSync(dir, fs.constants.W_OK);
  return "writable";
}, false);
check("SSH forwarding", () => {
  const result = spawnSync(resolveLocalExecutable("ssh") ?? "ssh", ["-h"], { encoding: "utf8" });
  const full = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  if (!full.includes("-L") || !full.includes("-R")) throw new Error("OpenSSH local and remote forwarding options unavailable");
  return "-L and -R supported locally; remote hosts require an on-demand check";
}, false);
check("loopback endpoint", () => execFileSync(process.execPath, ["-e", "require('net').createServer().listen(0,'127.0.0.1',function(){this.close()})"], { encoding: "utf8", timeout: 3000 }) || "127.0.0.1 ephemeral port available", false);
check("Codex TUI defaults", () => {
  const animations = codexTuiAnimations();
  const pet = codexTuiPet();
  return `animations: ${animations}; pet: ${pet}; launch overrides use Codex -c config and do not edit ~/.codex/config.toml`;
}, false);
check("local tmux requirement", () => {
  const localTargets = enabledLocalProjectTargets();
  if (localTargets.length === 0) return "no enabled local project targets";
  const resolved = resolveLocalExecutable("tmux");
  if (!resolved) {
    throw new Error(`BLOCKING for local project sessions: tmux is required on this Mac. Install with: brew install tmux. Verify with: command -v tmux && tmux -V${localPathHint()}`);
  }
  return `enabled local targets: ${localTargets.map((host) => host.id).join(", ")}; tmux: ${resolved}`;
}, false);
check("node-pty", () => probeNodePty(), requiresSshTooling && !allowPipedSshFallback);
check(".env.local", () => {
  if (!fs.existsSync(path.join(root, ".env.local"))) throw new Error("missing; run npm run init:local");
  return "found";
});
check("hosts file", () => {
  if (!fs.existsSync(hostsFile)) throw new Error("missing; run npm run init:local");
  if (hostInspection.error) throw new Error(hostInspection.error);
  return path.relative(root, hostsFile) || hostsFile;
});
check("ssh key registry", () => {
  if (!fs.existsSync(keysFile)) throw new Error("missing; run npm run init:local");
  const stats = fs.lstatSync(keysFile);
  if (stats.isSymbolicLink() || !stats.isFile()) throw new Error("must be a regular file, not a symlink");
  const parsed = JSON.parse(fs.readFileSync(keysFile, "utf8"));
  if (!Array.isArray(parsed.keys)) throw new Error("keys must be an array");
  return path.relative(root, keysFile) || keysFile;
});
check("ssh key vault", () => {
  const dir = path.join(root, ".local", "ssh-keys");
  if (!fs.existsSync(dir)) throw new Error("missing; run npm run init:local");
  const stats = fs.lstatSync(dir);
  if (stats.isSymbolicLink() || !stats.isDirectory()) throw new Error("must be a directory, not a symlink");
  const mode = stats.mode & 0o777;
  if (mode !== 0o700) throw new Error(`expected mode 0700, found 0${mode.toString(8)}`);
  return path.relative(root, dir);
});
check("local project roots", () => {
  const roots = (envValue("CODEX_MUX_LOCAL_PROJECT_ROOTS") ?? "").split(":").map((entry) => entry.trim()).filter(Boolean);
  if (roots.length === 0) return "none configured";
  const missing = roots.filter((entry) => !fs.existsSync(entry) || !fs.lstatSync(entry).isDirectory());
  if (missing.length > 0) throw new Error(`missing or not directories: ${missing.join(", ")}`);
  return roots.join(", ");
}, false);
check("local project targets", () => {
  if (!fs.existsSync(hostsFile)) return "hosts file missing";
  const localHosts = enabledLocalProjectTargets();
  if (localHosts.length === 0) return "none enabled";
  const missing = localHosts
    .map((host) => ({ id: host.id, cwd: host.defaultCwd }))
    .filter((host) => typeof host.cwd !== "string" || !fs.existsSync(host.cwd) || !fs.lstatSync(host.cwd).isDirectory());
  if (missing.length > 0) throw new Error(missing.map((host) => `${host.id}: ${host.cwd}`).join(", "));
  return localHosts.map((host) => `${host.id}: ${host.defaultCwd}`).join(", ");
}, false);

const remoteIndex = process.argv.indexOf("--remote");
if (remoteIndex !== -1) {
  const hostId = process.argv[remoteIndex + 1];
  if (!hostId || !/^[a-z0-9][a-z0-9_.-]{0,63}$/.test(hostId)) {
    checks.push({ name: "remote telemetry", status: "FAIL", detail: "Provide a configured host id: npm run doctor -- --remote <host-id>" });
  } else {
    try {
      const [{ HostRegistry }, { SshKeyRegistry }, { verifyRemoteCodexTelemetry, verifyRemoteForwarding }] = await Promise.all([
        import("../apps/server/dist/config/hostRegistry.js"),
        import("../apps/server/dist/config/sshKeyRegistry.js"),
        import("../apps/server/dist/sessions/adapters/SshTmuxCodexAdapter.js")
      ]);
      const keys = SshKeyRegistry.load(path.relative(root, keysFile), root);
      const hosts = HostRegistry.loadWithOptions(path.relative(root, hostsFile), root, { enableAppServer: true, sshKeyRegistry: keys });
      const host = hosts.getEnabled(hostId);
      if (host.adapter !== "ssh-tmux-codex") throw new Error("Selected host is not an SSH Codex host.");
      const version = await verifyRemoteCodexTelemetry(host, true);
      await verifyRemoteForwarding(host, true);
      checks.push({ name: "remote telemetry", status: "OK", detail: `${hostId}: ${version}; App Server, --remote, and SSH forwarding available` });
    } catch {
      checks.push({ name: "remote telemetry", status: "FAIL", detail: `${hostId}: check failed; verify SSH reachability, forwarding policy, and remote Codex version` });
    }
  }
}

function enabledLocalProjectTargets() {
  if (!fs.existsSync(hostsFile)) return [];
  const parsed = JSON.parse(fs.readFileSync(hostsFile, "utf8"));
  const hosts = Array.isArray(parsed.hosts) ? parsed.hosts : [];
  return hosts.filter((host) => host?.enabled !== false && host?.adapter === "local-tmux-codex");
}

let hasFailure = false;
for (const item of checks) {
  console.log(`${item.status.padEnd(5)} ${item.name}: ${item.detail}`);
  if (item.status === "FAIL") hasFailure = true;
}

if (hasFailure) process.exitCode = 1;
