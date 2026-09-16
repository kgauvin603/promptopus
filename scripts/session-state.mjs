#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import DatabaseConstructor from "better-sqlite3";

const root = findRepoRoot(process.cwd());
const env = readLocalEnv(root);
const dbFile = env.CODEX_MUX_DB_FILE ?? "./.local/state/codex-mux.sqlite";
const dbPath = path.resolve(root, dbFile);
const command = process.argv[2] ?? "list";

if (command === "help" || command === "--help" || command === "-h") {
  printUsage();
  process.exit(0);
}

if (!fs.existsSync(dbPath)) {
  console.log(`No SQLite state file found at ${path.relative(root, dbPath) || dbPath}.`);
  process.exit(0);
}

const db = new DatabaseConstructor(dbPath);
try {
  if (!tableExists(db, "sessions")) {
    console.log(`No sessions table found in ${path.relative(root, dbPath) || dbPath}.`);
  } else if (command === "list") {
    printSessions(listSessions(db));
  } else if (command === "clean") {
    const statuses = cleanStatusesFromArgs(process.argv.slice(3));
    if (statuses.length === 0) {
      throw new Error("Choose at least one cleanup status: --exited, --stale, or --error.");
    }
    const deleted = deleteSessionsByStatus(db, statuses);
    console.log(`Deleted ${deleted} persisted session row${deleted === 1 ? "" : "s"} with status: ${statuses.join(", ")}.`);
  } else {
    throw new Error(`Unknown command: ${command}`);
  }
} finally {
  db.close();
}

function printUsage() {
  console.log([
    "Usage:",
    "  npm run sessions -- list",
    "  npm run sessions -- clean --exited",
    "  npm run sessions -- clean --stale --exited",
    "",
    `State file: ${path.relative(root, dbPath) || dbPath}`
  ].join("\n"));
}

function listSessions(db) {
  const columns = tableColumns(db, "sessions");
  const adapterSelect = columns.has("adapter") ? "adapter" : "'ssh-tmux-codex' AS adapter";
  return db.prepare(`
    SELECT
      id,
      host_id AS hostId,
      cwd,
      tmux_name AS tmuxName,
      name,
      ${adapterSelect},
      status,
      created_at AS createdAt,
      updated_at AS updatedAt,
      exit_code AS exitCode,
      exit_signal AS exitSignal,
      error_message AS errorMessage
    FROM sessions
    ORDER BY updated_at DESC
  `).all();
}

function printSessions(rows) {
  if (rows.length === 0) {
    console.log("No persisted sessions.");
    return;
  }

  const view = rows.map((row) => ({
    id: row.id,
    status: row.status,
    host: row.hostId,
    adapter: row.adapter,
    updatedAt: row.updatedAt,
    cwd: row.cwd,
    tmuxName: row.tmuxName
  }));
  console.table(view);
}

function cleanStatusesFromArgs(args) {
  const statuses = new Set();
  for (const arg of args) {
    if (arg === "--exited") statuses.add("exited");
    else if (arg === "--stale") statuses.add("stale");
    else if (arg === "--error") statuses.add("error");
    else if (arg.startsWith("--status=")) {
      for (const status of arg.slice("--status=".length).split(",")) {
        const normalized = status.trim();
        if (["stale", "exited", "error"].includes(normalized)) statuses.add(normalized);
        else if (normalized.length > 0) throw new Error(`Cleanup status is not supported: ${normalized}`);
      }
    } else {
      throw new Error(`Unsupported cleanup argument: ${arg}`);
    }
  }
  return [...statuses];
}

function deleteSessionsByStatus(db, statuses) {
  const placeholders = statuses.map(() => "?").join(", ");
  const rows = db.prepare(`SELECT id FROM sessions WHERE status IN (${placeholders})`).all(...statuses);
  db.prepare(`DELETE FROM sessions WHERE status IN (${placeholders})`).run(...statuses);
  return rows.length;
}

function tableExists(db, tableName) {
  return db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(tableName) !== undefined;
}

function tableColumns(db, tableName) {
  const rows = db.prepare(`PRAGMA table_info(${tableName})`).all();
  return new Set(rows.map((row) => row.name));
}

function readLocalEnv(repoRoot) {
  const result = {};
  for (const file of [".env.local", ".env"]) {
    const filePath = path.join(repoRoot, file);
    if (!fs.existsSync(filePath)) continue;
    for (const line of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
      const equals = trimmed.indexOf("=");
      if (equals <= 0) continue;
      const key = trimmed.slice(0, equals).trim();
      const value = trimmed.slice(equals + 1).trim().replace(/^['"]|['"]$/g, "");
      if (result[key] === undefined) result[key] = value;
    }
  }
  return result;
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
