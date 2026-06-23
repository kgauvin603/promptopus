import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import DatabaseConstructor from "better-sqlite3";
import { normalizeLocalPath, normalizeRemotePath } from "./local-config.mjs";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function stateDbPath(root) {
  return path.join(root, ".local", "state", "codex-mux.sqlite");
}

export function normalizeResumeSessionName(value) {
  const trimmed = String(value ?? "").trim();
  if (trimmed.length === 0) throw new Error("--name is required for resume memory import");
  return trimmed.slice(0, 160);
}

export function parseExternalCodexSessionId(input) {
  const value = String(input ?? "").trim();
  if (value.length === 0) throw new Error("Codex session id is required");
  if (/[\u0000-\u001f\u007f]/.test(value)) throw new Error("Codex session id must not contain control characters");
  if (/[;"'`$|&<>()[\]{}]/.test(value)) throw new Error("Codex session id must not contain shell metacharacters");
  if (UUID_RE.test(value)) return value.toLowerCase();
  const command = value.match(/^codex\s+resume\s+([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i);
  if (command?.[1]) return command[1].toLowerCase();
  throw new Error("Codex session id must be a UUID or exactly: codex resume <uuid>");
}

export function previewResumeArg(value) {
  return value.length <= 16 ? value : `${value.slice(0, 8)}...${value.slice(-4)}`;
}

export function resumeMemoryId({ hostId, cwd, sessionName }) {
  return crypto
    .createHash("sha256")
    .update(`${hostId}\0${normalizeRemotePath(cwd)}\0${sessionName.trim()}`)
    .digest("hex")
    .slice(0, 24);
}

export function assertAllowedTargetCwd(host, cwd) {
  const normalized = host.adapter === "local-tmux-codex" ? normalizeLocalPath(cwd) : normalizeRemotePath(cwd);
  const allowed = host.allowedCwds.some((entry) => {
    const allowedPath = host.adapter === "local-tmux-codex" ? normalizeLocalPath(String(entry)) : normalizeRemotePath(String(entry));
    const clean = allowedPath.replace(/\/$/, "");
    return normalized === allowedPath || normalized.startsWith(`${clean}/`);
  });
  if (!allowed) throw new Error(`cwd is outside allowlist for ${host.id}: ${normalized}`);
  return normalized;
}

export function openResumeDb(root) {
  const dbPath = stateDbPath(root);
  fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
  const db = new DatabaseConstructor(dbPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS codex_resume_memory (
      id TEXT PRIMARY KEY,
      host_id TEXT NOT NULL,
      cwd TEXT NOT NULL,
      session_name TEXT NOT NULL,
      strategy TEXT NOT NULL,
      resume_arg TEXT,
      resume_arg_preview TEXT,
      display_resume_command TEXT,
      captured_at TEXT,
      saved_at TEXT,
      source_session_id TEXT,
      tmux_name TEXT,
      codex_command TEXT,
      source TEXT NOT NULL DEFAULT 'captured',
      note TEXT,
      imported_at TEXT,
      status TEXT NOT NULL,
      reason TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(host_id, cwd, session_name)
    ) STRICT;
  `);
  for (const [column, definition] of [
    ["source", "TEXT NOT NULL DEFAULT 'captured'"],
    ["note", "TEXT"],
    ["imported_at", "TEXT"]
  ]) {
    const columns = new Set(db.prepare("PRAGMA table_info(codex_resume_memory)").all().map((row) => row.name));
    if (!columns.has(column)) db.exec(`ALTER TABLE codex_resume_memory ADD COLUMN ${column} ${definition}`);
  }
  return db;
}
