import fs from "node:fs";
import path from "node:path";
import DatabaseConstructor from "better-sqlite3";
import type BetterSqlite3 from "better-sqlite3";
import type { SessionStatus, SessionSummary } from "@codex-mux/shared/protocol";
import type { AuditEventRecord } from "./auditLog.js";

const SCHEMA_VERSION = 1;

interface SessionRow {
  id: string;
  host_id: string;
  cwd: string;
  tmux_name: string;
  name: string;
  status: SessionStatus;
  created_at: string;
  updated_at: string;
  exit_code: number | null;
  exit_signal: string | null;
  error_message: string | null;
}

export interface PersistedSessionMetadata {
  id: string;
  hostId: string;
  cwd: string;
  tmuxName: string;
  name: string;
  status: SessionStatus;
  createdAt: string;
  updatedAt: string;
  exitCode: number | null;
  exitSignal: string | null;
  errorMessage: string | null;
}

export class SessionStore {
  private readonly resolvedPath: string;
  private readonly db: BetterSqlite3.Database;
  private readonly upsertSessionStatement: BetterSqlite3.Statement<[{
    id: string;
    hostId: string;
    cwd: string;
    tmuxName: string;
    name: string;
    status: SessionStatus;
    createdAt: string;
    updatedAt: string;
    exitCode: number | null;
    exitSignal: string | null;
    errorMessage: string | null;
  }]>;
  private readonly listRecoverableStatement: BetterSqlite3.Statement<[], SessionRow>;
  private readonly insertAuditEventStatement: BetterSqlite3.Statement<[{
    timestamp: string;
    type: string;
    actor: string;
    sessionId: string | null;
    hostId: string | null;
    cwd: string | null;
    metadataJson: string | null;
  }]>;

  constructor(filePath: string, repoRoot: string) {
    const resolved = path.resolve(repoRoot, filePath);
    this.resolvedPath = resolved;
    const dir = path.dirname(resolved);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
    this.db = new DatabaseConstructor(resolved);
    this.chmodDatabaseFiles();
    this.initializeSchema();
    this.chmodDatabaseFiles();

    this.upsertSessionStatement = this.db.prepare(`
      INSERT INTO sessions (
        id,
        host_id,
        cwd,
        tmux_name,
        name,
        status,
        created_at,
        updated_at,
        exit_code,
        exit_signal,
        error_message
      )
      VALUES (
        @id,
        @hostId,
        @cwd,
        @tmuxName,
        @name,
        @status,
        @createdAt,
        @updatedAt,
        @exitCode,
        @exitSignal,
        @errorMessage
      )
      ON CONFLICT(id) DO UPDATE SET
        host_id = excluded.host_id,
        cwd = excluded.cwd,
        tmux_name = excluded.tmux_name,
        name = excluded.name,
        status = excluded.status,
        updated_at = excluded.updated_at,
        exit_code = excluded.exit_code,
        exit_signal = excluded.exit_signal,
        error_message = excluded.error_message
    `);
    this.listRecoverableStatement = this.db.prepare(`
      SELECT
        id,
        host_id,
        cwd,
        tmux_name,
        name,
        status,
        created_at,
        updated_at,
        exit_code,
        exit_signal,
        error_message
      FROM sessions
      WHERE status NOT IN ('exited', 'error')
      ORDER BY updated_at DESC
    `);
    this.insertAuditEventStatement = this.db.prepare(`
      INSERT INTO audit_events (
        timestamp,
        type,
        actor,
        session_id,
        host_id,
        cwd,
        metadata_json
      )
      VALUES (
        @timestamp,
        @type,
        @actor,
        @sessionId,
        @hostId,
        @cwd,
        @metadataJson
      )
    `);
  }

  upsertSession(summary: SessionSummary): void {
    this.upsertSessionStatement.run({
      id: summary.id,
      hostId: summary.hostId,
      cwd: summary.cwd,
      tmuxName: summary.tmuxName,
      name: summary.name,
      status: summary.status,
      createdAt: summary.createdAt,
      updatedAt: summary.updatedAt,
      exitCode: summary.exitCode ?? null,
      exitSignal: summary.exitSignal ?? null,
      errorMessage: summary.errorMessage ?? null
    });
    this.chmodDatabaseFiles();
  }

  listRecoverableSessions(): PersistedSessionMetadata[] {
    return this.listRecoverableStatement.all().map((row) => ({
      id: row.id,
      hostId: row.host_id,
      cwd: row.cwd,
      tmuxName: row.tmux_name,
      name: row.name,
      status: row.status,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      exitCode: row.exit_code,
      exitSignal: row.exit_signal,
      errorMessage: row.error_message
    }));
  }

  writeAuditEvent(event: AuditEventRecord): void {
    this.insertAuditEventStatement.run({
      timestamp: event.timestamp,
      type: event.type,
      actor: event.actor,
      sessionId: event.sessionId ?? null,
      hostId: event.hostId ?? null,
      cwd: event.cwd ?? null,
      metadataJson: event.metadata === undefined ? null : JSON.stringify(event.metadata)
    });
    this.chmodDatabaseFiles();
  }

  close(): void {
    this.db.close();
  }

  private initializeSchema(): void {
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("foreign_keys = ON");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        host_id TEXT NOT NULL,
        cwd TEXT NOT NULL,
        tmux_name TEXT NOT NULL,
        name TEXT NOT NULL,
        status TEXT NOT NULL CHECK (
          status IN (
            'creating',
            'connecting',
            'connected',
            'detached',
            'recoverable',
            'exited',
            'error'
          )
        ),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        exit_code INTEGER,
        exit_signal TEXT,
        error_message TEXT
      ) STRICT;

      CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_host_tmux
        ON sessions(host_id, tmux_name);

      CREATE INDEX IF NOT EXISTS idx_sessions_status_updated
        ON sessions(status, updated_at);

      CREATE TABLE IF NOT EXISTS audit_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp TEXT NOT NULL,
        type TEXT NOT NULL,
        actor TEXT NOT NULL,
        session_id TEXT,
        host_id TEXT,
        cwd TEXT,
        metadata_json TEXT
      ) STRICT;

      CREATE INDEX IF NOT EXISTS idx_audit_events_session_time
        ON audit_events(session_id, timestamp);

      CREATE INDEX IF NOT EXISTS idx_audit_events_type_time
        ON audit_events(type, timestamp);

      PRAGMA user_version = ${SCHEMA_VERSION};
    `);
  }

  private chmodDatabaseFiles(): void {
    for (const filePath of [this.resolvedPath, `${this.resolvedPath}-wal`, `${this.resolvedPath}-shm`]) {
      if (fs.existsSync(filePath)) fs.chmodSync(filePath, 0o600);
    }
  }
}
