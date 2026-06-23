import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { spawn, spawnSync } from "node:child_process";
import DatabaseConstructor from "better-sqlite3";

export const PRESERVED_STATE_PATHS = [
  ".env.local",
  "config/hosts.local.json",
  "config/ssh-keys.local.json",
  ".local/ssh-keys",
  ".local/state",
  ".local/audit"
];

export const WRAPPER_SPECS = [
  ["codex-mux-start.command", "local:start"],
  ["codex-mux-stop.command", "local:stop"],
  ["codex-mux-restart.command", "local:restart"],
  ["codex-mux-status.command", "local:status"],
  ["codex-mux-save-stop.command", "local:save-stop"]
];

const DEFAULT_PORT = 4321;
const HEALTH_TIMEOUT_MS = 15_000;
const STOP_GRACE_MS = 8_000;
const STOP_TERM_MS = 5_000;
const SAVE_STOP_TIMEOUT_MS = 30_000;

export function findStrictRepoRoot(start = process.cwd()) {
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
    if (parent === current) {
      throw new Error("Could not find the codex-mux repository root. Run this from ~/Projects/codex-mux.");
    }
    current = parent;
  }
}

export function runtimePaths(root) {
  const localDir = path.join(root, ".local");
  const runtimeDir = path.join(localDir, "runtime");
  const logsDir = path.join(localDir, "logs");
  const stateDir = path.join(localDir, "state");
  return {
    root,
    localDir,
    runtimeDir,
    logsDir,
    stateDir,
    pidFile: path.join(runtimeDir, "codex-mux.pid"),
    urlFile: path.join(runtimeDir, "codex-mux.url"),
    startedAtFile: path.join(runtimeDir, "codex-mux.started-at"),
    outLog: path.join(logsDir, "codex-mux.out.log"),
    errLog: path.join(logsDir, "codex-mux.err.log"),
    envFile: path.join(root, ".env.local"),
    hostsFile: path.join(root, "config", "hosts.local.json"),
    keysFile: path.join(root, "config", "ssh-keys.local.json"),
    sshKeysDir: path.join(localDir, "ssh-keys"),
    auditDir: path.join(localDir, "audit"),
    dbFile: path.join(stateDir, "codex-mux.sqlite"),
    serverEntry: path.join(root, "apps", "server", "dist", "index.js"),
    webIndex: path.join(root, "apps", "web", "dist", "index.html")
  };
}

export function ensureRuntimeDirs(root) {
  const paths = runtimePaths(root);
  for (const dir of [paths.runtimeDir, paths.logsDir, paths.stateDir]) {
    ensurePrivateDirectory(dir);
  }
  return paths;
}

export function assertStartPrerequisites(root) {
  const paths = runtimePaths(root);
  const missing = [];
  if (!fs.existsSync(paths.envFile)) missing.push(".env.local");
  if (!fs.existsSync(paths.hostsFile)) missing.push("config/hosts.local.json");
  if (!fs.existsSync(paths.keysFile)) missing.push("config/ssh-keys.local.json");
  if (missing.length > 0) {
    throw new Error([
      `Missing local setup file${missing.length === 1 ? "" : "s"}: ${missing.join(", ")}.`,
      "Run npm run init:local from the repository root. local:start will not overwrite local state."
    ].join("\n"));
  }
}

export function readEnvFile(root) {
  const filePath = runtimePaths(root).envFile;
  if (!fs.existsSync(filePath)) return {};
  const env = {};
  const text = fs.readFileSync(filePath, "utf8");
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const index = line.indexOf("=");
    if (index <= 0) continue;
    env[line.slice(0, index)] = line.slice(index + 1);
  }
  return env;
}

export function localUrl(root) {
  const env = readEnvFile(root);
  const port = Number.parseInt(env.CODEX_MUX_PORT ?? "", 10);
  const safePort = Number.isInteger(port) && port >= 1 && port <= 65535 ? port : DEFAULT_PORT;
  return `http://127.0.0.1:${safePort}`;
}

export function readOwnerToken(root) {
  return readEnvFile(root).CODEX_MUX_OWNER_TOKEN ?? null;
}

export function productionBuildExists(root) {
  const paths = runtimePaths(root);
  return fs.existsSync(paths.serverEntry) && fs.existsSync(paths.webIndex);
}

export function runProductionBuild(root) {
  const result = spawnSync("npm", ["run", "build"], {
    cwd: root,
    stdio: "inherit",
    env: { ...process.env, CODEX_MUX_REPO_ROOT: root }
  });
  if (result.status !== 0) throw new Error(`npm run build failed with status ${result.status ?? "unknown"}.`);
}

export function readPid(pidFile) {
  if (!fs.existsSync(pidFile)) return null;
  const raw = fs.readFileSync(pidFile, "utf8").trim();
  if (!/^[0-9]+$/.test(raw)) return null;
  const pid = Number(raw);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
}

export function isProcessAlive(pid) {
  if (!pid || !Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

export function cleanupRuntimeFiles(root) {
  const paths = runtimePaths(root);
  for (const filePath of [paths.pidFile, paths.urlFile, paths.startedAtFile]) {
    fs.rmSync(filePath, { force: true });
  }
}

export async function startLocal(root, options = {}) {
  const log = options.log ?? console.log;
  const buildIfMissing = options.buildIfMissing ?? true;
  const paths = ensureRuntimeDirs(root);
  assertStartPrerequisites(root);

  const existingPid = readPid(paths.pidFile);
  const url = localUrl(root);
  if (existingPid && isProcessAlive(existingPid)) {
    fs.writeFileSync(paths.urlFile, `${url}\n`, { encoding: "utf8", mode: 0o600 });
    log(`codex-mux is already running.`);
    log(`PID: ${existingPid}`);
    printRuntimeSummary(root, log);
    return { status: "already-running", pid: existingPid, url };
  }
  if (existingPid) cleanupRuntimeFiles(root);

  if (!productionBuildExists(root)) {
    if (!buildIfMissing) {
      throw new Error("Missing production build output. Run npm run build before npm run local:start.");
    }
    log("Production build output is missing; running npm run build first.");
    runProductionBuild(root);
  }

  const outFd = fs.openSync(paths.outLog, "a", 0o600);
  const errFd = fs.openSync(paths.errLog, "a", 0o600);
  let child;
  try {
    child = spawn(process.execPath, [paths.serverEntry], {
      cwd: root,
      detached: true,
      stdio: ["ignore", outFd, errFd],
      env: {
        ...process.env,
        CODEX_MUX_REPO_ROOT: root,
        NODE_ENV: "production",
        CODEX_MUX_HOST: "127.0.0.1",
        CODEX_MUX_PORT: String(new URL(url).port || DEFAULT_PORT),
        CODEX_MUX_PUBLIC_ORIGIN: url,
        CODEX_MUX_ALLOW_NON_LOOPBACK: "false"
      }
    });
  } finally {
    fs.closeSync(outFd);
    fs.closeSync(errFd);
  }

  fs.writeFileSync(paths.pidFile, `${child.pid}\n`, { encoding: "utf8", mode: 0o600 });
  fs.writeFileSync(paths.urlFile, `${url}\n`, { encoding: "utf8", mode: 0o600 });
  fs.writeFileSync(paths.startedAtFile, `${new Date().toISOString()}\n`, { encoding: "utf8", mode: 0o600 });
  child.unref();

  try {
    await waitForHealth(url, options.healthTimeoutMs ?? HEALTH_TIMEOUT_MS);
  } catch (error) {
    if (isProcessAlive(child.pid)) {
      try {
        process.kill(child.pid, "SIGTERM");
      } catch {
        // Best effort cleanup after failed startup.
      }
    }
    throw error;
  }

  log("codex-mux started.");
  log(`PID: ${child.pid}`);
  printRuntimeSummary(root, log);
  return { status: "started", pid: child.pid, url };
}

export async function stopLocal(root, options = {}) {
  const log = options.log ?? console.log;
  const paths = ensureRuntimeDirs(root);
  const pid = readPid(paths.pidFile);
  if (!pid || !isProcessAlive(pid)) {
    cleanupRuntimeFiles(root);
    log("codex-mux is not running. Removed stale runtime PID files if present.");
    return { status: "not-running", pid };
  }

  log(`Stopping codex-mux PID ${pid}. Normal stop is detach-only and preserves local state.`);
  sendSignal(pid, "SIGINT");
  if (!(await waitForExit(pid, options.graceMs ?? STOP_GRACE_MS))) {
    log("Graceful SIGINT timed out; sending SIGTERM to the local backend process.");
    sendSignal(pid, "SIGTERM");
  }
  if (isProcessAlive(pid) && !(await waitForExit(pid, options.termMs ?? STOP_TERM_MS))) {
    log("SIGTERM timed out; sending SIGKILL to the local backend process only.");
    sendSignal(pid, "SIGKILL");
    await waitForExit(pid, 2_000);
  }

  cleanupRuntimeFiles(root);
  log("codex-mux stopped. Persistent state was not removed.");
  return { status: "stopped", pid };
}

export async function restartLocal(root, options = {}) {
  await stopLocal(root, options);
  return startLocal(root, options);
}

export async function saveStopLocal(root, options = {}) {
  const log = options.log ?? console.log;
  const fetchImpl = options.fetchImpl ?? fetch;
  const stopImpl = options.stopImpl ?? stopLocal;
  const paths = ensureRuntimeDirs(root);
  const pid = readPid(paths.pidFile);
  if (!pid || !isProcessAlive(pid)) {
    return stopImpl(root, options);
  }

  const url = readRuntimeUrl(root) ?? localUrl(root);
  const token = readOwnerToken(root);
  if (!token) {
    throw new Error("Missing CODEX_MUX_OWNER_TOKEN in .env.local; cannot request save-stop.");
  }

  log("save-stop asks active Codex sessions to /quit and capture resume memory before local shutdown.");
  const response = await fetchImpl(`${url}/api/sessions/save-close-active`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` }
  });
  if (!response.ok) {
    throw new Error(`save-close request failed with HTTP ${response.status}.`);
  }
  const body = await response.json();
  const requested = Array.isArray(body.requested) ? body.requested : [];
  log(`Save-close requested for ${requested.length} active Codex session${requested.length === 1 ? "" : "s"}.`);
  if (requested.length > 0) {
    await waitForSaveClose(url, token, requested, {
      fetchImpl,
      timeoutMs: options.saveTimeoutMs ?? SAVE_STOP_TIMEOUT_MS,
      log
    });
  }
  return stopImpl(root, options);
}

export function collectLocalStatus(root) {
  const paths = runtimePaths(root);
  const pid = readPid(paths.pidFile);
  const running = pid !== null && isProcessAlive(pid);
  const url = readRuntimeUrl(root) ?? localUrl(root);
  const env = readEnvFile(root);
  const dbPath = path.resolve(root, env.CODEX_MUX_DB_FILE ?? "./.local/state/codex-mux.sqlite");

  return {
    running,
    pid,
    url,
    paths,
    persistent: Object.fromEntries(PRESERVED_STATE_PATHS.map((relative) => [relative, fs.existsSync(path.join(root, relative))])),
    counts: {
      hosts: countHosts(paths.hostsFile),
      sshKeys: countSshKeys(paths.keysFile),
      sessions: countSqliteRows(dbPath, "sessions"),
      resumeMemory: countSqliteRows(dbPath, "codex_resume_memory", "status IN ('available', 'not-captured')")
    }
  };
}

export function formatLocalStatus(status) {
  const rel = (filePath) => path.relative(status.paths.root, filePath) || filePath;
  const lines = [
    `Status: ${status.running ? "running" : "stopped"}`,
    `PID: ${status.pid ?? "none"}`,
    `URL: ${status.url}`,
    `stdout log: ${rel(status.paths.outLog)}`,
    `stderr log: ${rel(status.paths.errLog)}`,
    `state dir: ${rel(status.paths.stateDir)}`,
    `runtime dir: ${rel(status.paths.runtimeDir)}`,
    "",
    "Persistent local state:",
    ...PRESERVED_STATE_PATHS.map((relative) => `  ${status.persistent[relative] ? "OK" : "MISSING"} ${relative}`),
    "",
    "Safe counts:",
    `  configured hosts: ${formatCount(status.counts.hosts)}`,
    `  registered SSH keys: ${formatCount(status.counts.sshKeys)}`,
    `  persisted sessions: ${formatCount(status.counts.sessions)}`,
    `  saved Codex resume memories: ${formatCount(status.counts.resumeMemory)}`
  ];
  return `${lines.join("\n")}\n`;
}

export function installProjectWrappers(root, options = {}) {
  const log = options.log ?? console.log;
  const parent = path.dirname(root);
  const written = [];
  for (const [filename, scriptName] of WRAPPER_SPECS) {
    const wrapperPath = path.join(parent, filename);
    fs.writeFileSync(wrapperPath, buildWrapperContent(root, scriptName), { encoding: "utf8", mode: 0o755 });
    fs.chmodSync(wrapperPath, 0o755);
    written.push(wrapperPath);
    log(`Installed ${wrapperPath}`);
  }
  return written;
}

export function uninstallProjectWrappers(root, options = {}) {
  const log = options.log ?? console.log;
  const parent = path.dirname(root);
  const removed = [];
  for (const [filename] of WRAPPER_SPECS) {
    const wrapperPath = path.join(parent, filename);
    fs.rmSync(wrapperPath, { force: true });
    removed.push(wrapperPath);
    log(`Removed ${wrapperPath}`);
  }
  return removed;
}

export function buildWrapperContent(root, scriptName) {
  const quotedRoot = shellSingleQuote(root);
  return [
    "#!/bin/zsh",
    "set -u",
    `cd ${quotedRoot} || exit 1`,
    `npm run ${scriptName}`,
    "status=$?",
    "echo",
    "echo 'Press Return to close this window.'",
    "read '? '",
    "exit $status",
    ""
  ].join("\n");
}

export function printRuntimeSummary(root, log = console.log) {
  const paths = runtimePaths(root);
  log(`URL: ${readRuntimeUrl(root) ?? localUrl(root)}`);
  log(`stdout log: ${path.relative(root, paths.outLog)}`);
  log(`stderr log: ${path.relative(root, paths.errLog)}`);
  log(`state dir: ${path.relative(root, paths.stateDir)}`);
  log(`runtime dir: ${path.relative(root, paths.runtimeDir)}`);
}

export function readRuntimeUrl(root) {
  const filePath = runtimePaths(root).urlFile;
  if (!fs.existsSync(filePath)) return null;
  const value = fs.readFileSync(filePath, "utf8").trim();
  return value.startsWith("http://127.0.0.1:") ? value : null;
}

async function waitForHealth(url, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${url}/healthz`);
      if (response.ok) return;
    } catch {
      // Retry until the backend is listening.
    }
    await sleep(200);
  }
  throw new Error(`Timed out waiting for ${url}/healthz. Check .local/logs/codex-mux.err.log.`);
}

async function waitForSaveClose(url, token, sessionIds, options) {
  const pending = new Set(sessionIds);
  const deadline = Date.now() + options.timeoutMs;
  while (pending.size > 0 && Date.now() < deadline) {
    try {
      const response = await options.fetchImpl(`${url}/api/sessions`, {
        headers: { Authorization: `Bearer ${token}` }
      });
      if (response.ok) {
        const body = await response.json();
        const sessions = Array.isArray(body.sessions) ? body.sessions : [];
        for (const id of [...pending]) {
          const session = sessions.find((candidate) => candidate.id === id);
          if (!session || !["connecting", "connected", "saving-resume"].includes(session.status)) {
            pending.delete(id);
          }
        }
      }
    } catch {
      break;
    }
    if (pending.size > 0) await sleep(500);
  }

  if (pending.size > 0) {
    options.log(`Timed out waiting for ${pending.size} session${pending.size === 1 ? "" : "s"} to save-close; stopping local server anyway.`);
  }
}

function sendSignal(pid, signal) {
  try {
    process.kill(pid, signal);
  } catch (error) {
    if (error?.code !== "ESRCH") throw error;
  }
}

async function waitForExit(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) return true;
    await sleep(150);
  }
  return !isProcessAlive(pid);
}

function countHosts(filePath) {
  try {
    const parsed = readJson(filePath);
    return Array.isArray(parsed.hosts) ? parsed.hosts.length : 0;
  } catch {
    return null;
  }
}

function countSshKeys(filePath) {
  try {
    const parsed = readJson(filePath);
    return Array.isArray(parsed.keys) ? parsed.keys.length : 0;
  } catch {
    return null;
  }
}

function countSqliteRows(dbPath, tableName, whereClause = "1=1") {
  if (!fs.existsSync(dbPath)) return null;
  let db;
  try {
    db = new DatabaseConstructor(dbPath, { readonly: true, fileMustExist: true });
    const exists = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(tableName);
    if (!exists) return 0;
    const row = db.prepare(`SELECT COUNT(*) AS count FROM ${tableName} WHERE ${whereClause}`).get();
    return typeof row?.count === "number" ? row.count : null;
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

function readJson(filePath) {
  const stats = fs.lstatSync(filePath);
  if (stats.isSymbolicLink() || !stats.isFile()) throw new Error(`Refusing to read unsafe file: ${filePath}`);
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function formatCount(value) {
  return value === null ? "unavailable" : String(value);
}

function ensurePrivateDirectory(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stats = fs.lstatSync(dir);
  if (stats.isSymbolicLink() || !stats.isDirectory()) throw new Error(`Refusing to use unsafe directory: ${dir}`);
  fs.chmodSync(dir, 0o700);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function shellSingleQuote(value) {
  return `'${value.replaceAll("'", "'\\''")}'`;
}
