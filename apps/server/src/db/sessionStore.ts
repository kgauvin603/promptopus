import fs from "node:fs";
import path from "node:path";
import DatabaseConstructor from "better-sqlite3";
import type BetterSqlite3 from "better-sqlite3";
import type { AdapterKind, CodexResumeMemory, ResumeMemorySource, ResumeMemoryStatus, ResumeStrategy, SessionStatus, SessionSummary, SessionTelemetrySummary } from "@promptopus/shared/protocol";
import type { AuditEventRecord } from "./auditLog.js";

const SCHEMA_VERSION = 5;

interface SessionRow {
  id: string;
  host_id: string;
  cwd: string;
  tmux_name: string;
  name: string;
  adapter: AdapterKind;
  status: SessionStatus;
  created_at: string;
  updated_at: string;
  exit_code: number | null;
  exit_signal: string | null;
  error_message: string | null;
  telemetry_json: string | null;
}

interface ResumeMemoryRow {
  id: string;
  host_id: string;
  cwd: string;
  session_name: string;
  strategy: ResumeStrategy;
  resume_arg: string | null;
  resume_arg_preview: string | null;
  display_resume_command: string | null;
  captured_at: string | null;
  saved_at: string | null;
  source_session_id: string | null;
  tmux_name: string | null;
  codex_command: string | null;
  source: ResumeMemorySource | null;
  note: string | null;
  imported_at: string | null;
  status: ResumeMemoryStatus;
  reason: string | null;
  created_at: string;
  updated_at: string;
}

export interface PersistedSessionMetadata {
  id: string;
  hostId: string;
  cwd: string;
  tmuxName: string;
  name: string;
  adapter: AdapterKind;
  status: SessionStatus;
  createdAt: string;
  updatedAt: string;
  exitCode: number | null;
  exitSignal: string | null;
  errorMessage: string | null;
  telemetry?: SessionTelemetrySummary;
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
    adapter: AdapterKind;
    status: SessionStatus;
    createdAt: string;
    updatedAt: string;
    exitCode: number | null;
    exitSignal: string | null;
    errorMessage: string | null;
    telemetryJson: string | null;
  }]>;
  private readonly listStaleStatement: BetterSqlite3.Statement<[], SessionRow>;
  private readonly listSessionsStatement: BetterSqlite3.Statement<[], SessionRow>;
  private readonly deleteSessionByIdStatement: BetterSqlite3.Statement<[string]>;
  private readonly upsertResumeMemoryStatement: BetterSqlite3.Statement<[{
    id: string;
    hostId: string;
    cwd: string;
    sessionName: string;
    strategy: ResumeStrategy;
    resumeArg: string | null;
    resumeArgPreview: string | null;
    displayResumeCommand: string | null;
    capturedAt: string | null;
    savedAt: string | null;
    sourceSessionId: string | null;
    tmuxName: string | null;
    codexCommand: string | null;
    source: ResumeMemorySource | null;
    note: string | null;
    importedAt: string | null;
    status: ResumeMemoryStatus;
    reason: string | null;
    createdAt: string;
    updatedAt: string;
  }]>;
  private readonly listResumeMemoryStatement: BetterSqlite3.Statement<[], ResumeMemoryRow>;
  private readonly getResumeMemoryStatement: BetterSqlite3.Statement<[string, string, string], ResumeMemoryRow>;
  private readonly getAnyResumeMemoryStatement: BetterSqlite3.Statement<[string, string, string], ResumeMemoryRow>;
  private readonly forgetResumeMemoryStatement: BetterSqlite3.Statement<[{
    hostId: string;
    cwd: string;
    sessionName: string;
    updatedAt: string;
  }]>;
  private readonly listNotCapturedResumeMemoryStatement: BetterSqlite3.Statement<[], ResumeMemoryRow>;
  private readonly clearNotCapturedResumeMemoryStatement: BetterSqlite3.Statement<[string]>;
  private readonly insertAuditEventStatement: BetterSqlite3.Statement<[{
    timestamp: string;
    type: string;
    actor: string;
    sessionId: string | null;
    hostId: string | null;
    cwd: string | null;
    adapter: string | null;
    result: string;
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
        adapter,
        status,
        created_at,
        updated_at,
        exit_code,
        exit_signal,
        error_message
        ,telemetry_json
      )
      VALUES (
        @id,
        @hostId,
        @cwd,
        @tmuxName,
        @name,
        @adapter,
        @status,
        @createdAt,
        @updatedAt,
        @exitCode,
        @exitSignal,
        @errorMessage
        ,@telemetryJson
      )
      ON CONFLICT(id) DO UPDATE SET
        host_id = excluded.host_id,
        cwd = excluded.cwd,
        tmux_name = excluded.tmux_name,
        name = excluded.name,
        adapter = excluded.adapter,
        status = excluded.status,
        updated_at = excluded.updated_at,
        exit_code = excluded.exit_code,
        exit_signal = excluded.exit_signal,
        error_message = excluded.error_message
        ,telemetry_json = excluded.telemetry_json
    `);
    this.listStaleStatement = this.db.prepare(`
      SELECT
        id,
        host_id,
        cwd,
        tmux_name,
        name,
        adapter,
        status,
        created_at,
        updated_at,
        exit_code,
        exit_signal,
        error_message
        ,telemetry_json
      FROM sessions
      WHERE status NOT IN ('exited', 'error')
      ORDER BY updated_at DESC
    `);
    this.listSessionsStatement = this.db.prepare(`
      SELECT
        id,
        host_id,
        cwd,
        tmux_name,
        name,
        adapter,
        status,
        created_at,
        updated_at,
        exit_code,
        exit_signal,
        error_message
        ,telemetry_json
      FROM sessions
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
        adapter,
        result,
        metadata_json
      )
      VALUES (
        @timestamp,
        @type,
        @actor,
        @sessionId,
        @hostId,
        @cwd,
        @adapter,
        @result,
        @metadataJson
      )
    `);
    this.deleteSessionByIdStatement = this.db.prepare("DELETE FROM sessions WHERE id = ?");
    this.upsertResumeMemoryStatement = this.db.prepare(`
      INSERT INTO codex_resume_memory (
        id,
        host_id,
        cwd,
        session_name,
        strategy,
        resume_arg,
        resume_arg_preview,
        display_resume_command,
        captured_at,
        saved_at,
        source_session_id,
        tmux_name,
        codex_command,
        source,
        note,
        imported_at,
        status,
        reason,
        created_at,
        updated_at
      )
      VALUES (
        @id,
        @hostId,
        @cwd,
        @sessionName,
        @strategy,
        @resumeArg,
        @resumeArgPreview,
        @displayResumeCommand,
        @capturedAt,
        @savedAt,
        @sourceSessionId,
        @tmuxName,
        @codexCommand,
        @source,
        @note,
        @importedAt,
        @status,
        @reason,
        @createdAt,
        @updatedAt
      )
      ON CONFLICT(host_id, cwd, session_name) DO UPDATE SET
        strategy = excluded.strategy,
        resume_arg = excluded.resume_arg,
        resume_arg_preview = excluded.resume_arg_preview,
        display_resume_command = excluded.display_resume_command,
        captured_at = excluded.captured_at,
        saved_at = excluded.saved_at,
        source_session_id = excluded.source_session_id,
        tmux_name = excluded.tmux_name,
        codex_command = excluded.codex_command,
        source = excluded.source,
        note = excluded.note,
        imported_at = excluded.imported_at,
        status = excluded.status,
        reason = excluded.reason,
        updated_at = excluded.updated_at
    `);
    this.listResumeMemoryStatement = this.db.prepare(`
      SELECT
        id,
        host_id,
        cwd,
        session_name,
        strategy,
        resume_arg,
        resume_arg_preview,
        display_resume_command,
        captured_at,
        saved_at,
        source_session_id,
        tmux_name,
        codex_command,
        source,
        note,
        imported_at,
        status,
        reason,
        created_at,
        updated_at
      FROM codex_resume_memory
      WHERE status IN ('available', 'not-captured')
      ORDER BY updated_at DESC
    `);
    this.getResumeMemoryStatement = this.db.prepare(`
      SELECT
        id,
        host_id,
        cwd,
        session_name,
        strategy,
        resume_arg,
        resume_arg_preview,
        display_resume_command,
        captured_at,
        saved_at,
        source_session_id,
        tmux_name,
        codex_command,
        source,
        note,
        imported_at,
        status,
        reason,
        created_at,
        updated_at
      FROM codex_resume_memory
      WHERE host_id = ? AND cwd = ? AND session_name = ? AND status = 'available'
      LIMIT 1
    `);
    this.getAnyResumeMemoryStatement = this.db.prepare(`
      SELECT
        id,
        host_id,
        cwd,
        session_name,
        strategy,
        resume_arg,
        resume_arg_preview,
        display_resume_command,
        captured_at,
        saved_at,
        source_session_id,
        tmux_name,
        codex_command,
        source,
        note,
        imported_at,
        status,
        reason,
        created_at,
        updated_at
      FROM codex_resume_memory
      WHERE host_id = ? AND cwd = ? AND session_name = ?
      LIMIT 1
    `);
    this.forgetResumeMemoryStatement = this.db.prepare(`
      UPDATE codex_resume_memory
      SET
        strategy = 'unavailable',
        resume_arg = NULL,
        resume_arg_preview = NULL,
        display_resume_command = NULL,
        captured_at = NULL,
        saved_at = NULL,
        status = 'forgotten',
        reason = 'forgotten by owner',
        updated_at = @updatedAt
      WHERE host_id = @hostId AND cwd = @cwd AND session_name = @sessionName
    `);
    this.listNotCapturedResumeMemoryStatement = this.db.prepare(`
      SELECT
        id,
        host_id,
        cwd,
        session_name,
        strategy,
        resume_arg,
        resume_arg_preview,
        display_resume_command,
        captured_at,
        saved_at,
        source_session_id,
        tmux_name,
        codex_command,
        source,
        note,
        imported_at,
        status,
        reason,
        created_at,
        updated_at
      FROM codex_resume_memory
      WHERE status = 'not-captured'
      ORDER BY updated_at DESC
    `);
    this.clearNotCapturedResumeMemoryStatement = this.db.prepare(`
      UPDATE codex_resume_memory
      SET
        strategy = 'unavailable',
        resume_arg = NULL,
        resume_arg_preview = NULL,
        display_resume_command = NULL,
        captured_at = NULL,
        saved_at = NULL,
        status = 'forgotten',
        reason = 'cleared by owner',
        updated_at = ?
      WHERE status = 'not-captured'
    `);
  }

  upsertSession(summary: SessionSummary): void {
    this.upsertSessionStatement.run({
      id: summary.id,
      hostId: summary.hostId,
      cwd: summary.cwd,
      tmuxName: summary.tmuxName,
      name: summary.name,
      adapter: summary.adapter,
      status: summary.status,
      createdAt: summary.createdAt,
      updatedAt: summary.updatedAt,
      exitCode: summary.exitCode ?? null,
      exitSignal: summary.exitSignal ?? null,
      errorMessage: summary.errorMessage ?? null
      ,telemetryJson: summary.telemetry === undefined ? null : JSON.stringify(summary.telemetry)
    });
    this.chmodDatabaseFiles();
  }

  listStaleSessions(): PersistedSessionMetadata[] {
    return this.listStaleStatement.all().map((row) => this.rowToSession(row));
  }

  listRecoverableSessions(): PersistedSessionMetadata[] {
    return this.listStaleSessions();
  }

  listSessions(): PersistedSessionMetadata[] {
    return this.listSessionsStatement.all().map((row) => this.rowToSession(row));
  }

  deleteSession(sessionId: string): boolean {
    const result = this.deleteSessionByIdStatement.run(sessionId);
    this.chmodDatabaseFiles();
    return result.changes > 0;
  }

  deleteSessionsByStatus(statuses: SessionStatus[]): number {
    if (statuses.length === 0) return 0;
    const rows = this.db.prepare<[string], { id: string }>(`
      SELECT id FROM sessions
      WHERE status IN (SELECT value FROM json_each(?))
    `).all(JSON.stringify(statuses));
    this.db.prepare<[string]>(`
      DELETE FROM sessions
      WHERE status IN (SELECT value FROM json_each(?))
    `).run(JSON.stringify(statuses));
    this.chmodDatabaseFiles();
    return rows.length;
  }

  upsertResumeMemory(memory: CodexResumeMemory): CodexResumeMemory {
    this.upsertResumeMemoryStatement.run({
      id: memory.id,
      hostId: memory.hostId,
      cwd: memory.cwd,
      sessionName: memory.sessionName,
      strategy: memory.strategy,
      resumeArg: memory.resumeArg ?? null,
      resumeArgPreview: memory.resumeArgPreview ?? null,
      displayResumeCommand: memory.displayResumeCommand ?? null,
      capturedAt: memory.capturedAt ?? null,
      savedAt: memory.savedAt ?? null,
      sourceSessionId: memory.sourceSessionId ?? null,
      tmuxName: memory.tmuxName ?? null,
      codexCommand: memory.codexCommand ?? null,
      source: memory.source ?? "captured",
      note: memory.note ?? null,
      importedAt: memory.importedAt ?? null,
      status: memory.status,
      reason: memory.reason ?? null,
      createdAt: memory.createdAt,
      updatedAt: memory.updatedAt
    });
    this.chmodDatabaseFiles();
    return memory;
  }

  listResumeMemory(): CodexResumeMemory[] {
    return this.listResumeMemoryStatement.all().map((row) => this.rowToResumeMemory(row));
  }

  getAvailableResumeMemory(hostId: string, cwd: string, sessionName: string): CodexResumeMemory | null {
    const row = this.getResumeMemoryStatement.get(hostId, cwd, sessionName);
    return row ? this.rowToResumeMemory(row) : null;
  }

  getResumeMemory(hostId: string, cwd: string, sessionName: string): CodexResumeMemory | null {
    const row = this.getAnyResumeMemoryStatement.get(hostId, cwd, sessionName);
    return row ? this.rowToResumeMemory(row) : null;
  }

  forgetResumeMemory(hostId: string, cwd: string, sessionName: string): CodexResumeMemory | null {
    const existing = this.getResumeMemory(hostId, cwd, sessionName);
    if (!existing) return null;
    const updatedAt = new Date().toISOString();
    this.forgetResumeMemoryStatement.run({ hostId, cwd, sessionName, updatedAt });
    this.chmodDatabaseFiles();
    const {
      resumeArg: _resumeArg,
      resumeArgPreview: _resumeArgPreview,
      displayResumeCommand: _displayResumeCommand,
      capturedAt: _capturedAt,
      savedAt: _savedAt,
      note: _note,
      importedAt: _importedAt,
      ...forgotten
    } = existing;
    return {
      ...forgotten,
      strategy: "unavailable",
      status: "forgotten",
      reason: "forgotten by owner",
      updatedAt
    };
  }

  clearNotCapturedResumeMemory(): CodexResumeMemory[] {
    const existing = this.listNotCapturedResumeMemoryStatement.all().map((row) => this.rowToResumeMemory(row));
    if (existing.length === 0) return [];
    const updatedAt = new Date().toISOString();
    this.clearNotCapturedResumeMemoryStatement.run(updatedAt);
    this.chmodDatabaseFiles();
    return existing.map((memory) => {
      const {
        resumeArg: _resumeArg,
        resumeArgPreview: _resumeArgPreview,
        displayResumeCommand: _displayResumeCommand,
        capturedAt: _capturedAt,
        savedAt: _savedAt,
        ...forgotten
      } = memory;
      return {
        ...forgotten,
        strategy: "unavailable",
        status: "forgotten",
        reason: "cleared by owner",
        updatedAt
      };
    });
  }

  private rowToSession(row: SessionRow): PersistedSessionMetadata {
    const telemetry = parseTelemetry(row.telemetry_json);
    return {
      id: row.id,
      hostId: row.host_id,
      cwd: row.cwd,
      tmuxName: row.tmux_name,
      name: row.name,
      adapter: row.adapter,
      status: row.status,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      exitCode: row.exit_code,
      exitSignal: row.exit_signal,
      errorMessage: row.error_message,
      ...(telemetry === undefined ? {} : { telemetry })
    };
  }

  private rowToResumeMemory(row: ResumeMemoryRow): CodexResumeMemory {
    return {
      id: row.id,
      hostId: row.host_id,
      cwd: row.cwd,
      sessionName: row.session_name,
      strategy: row.strategy,
      ...(row.resume_arg === null ? {} : { resumeArg: row.resume_arg }),
      ...(row.resume_arg_preview === null ? {} : { resumeArgPreview: row.resume_arg_preview }),
      ...(row.display_resume_command === null ? {} : { displayResumeCommand: row.display_resume_command }),
      ...(row.captured_at === null ? {} : { capturedAt: row.captured_at }),
      ...(row.saved_at === null ? {} : { savedAt: row.saved_at }),
      ...(row.source_session_id === null ? {} : { sourceSessionId: row.source_session_id }),
      ...(row.tmux_name === null ? {} : { tmuxName: row.tmux_name }),
      ...(row.codex_command === null ? {} : { codexCommand: row.codex_command }),
      ...(row.source === null ? {} : { source: row.source }),
      ...(row.note === null ? {} : { note: row.note }),
      ...(row.imported_at === null ? {} : { importedAt: row.imported_at }),
      status: row.status,
      ...(row.reason === null ? {} : { reason: row.reason }),
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  writeAuditEvent(event: AuditEventRecord): void {
    this.insertAuditEventStatement.run({
      timestamp: event.timestamp,
      type: event.type,
      actor: event.actor,
      sessionId: event.sessionId ?? null,
      hostId: event.hostId ?? null,
      cwd: event.cwd ?? null,
      adapter: event.adapter ?? null,
      result: event.result,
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
    this.migrateSessionsTable();
    this.migrateResumeMemoryTable();
    this.migrateAuditTable();
    this.createIndexes();
    this.db.pragma(`user_version = ${SCHEMA_VERSION}`);
  }

  private migrateSessionsTable(): void {
    if (!this.tableExists("sessions")) {
      this.createSessionsTable("sessions");
      return;
    }

    const columns = this.tableColumns("sessions");
    const currentVersion = Number(this.db.pragma("user_version", { simple: true }));
      const needsMigration =
      !columns.has("adapter") ||
      !columns.has("telemetry_json") ||
      currentVersion < SCHEMA_VERSION;

    if (!needsMigration) return;

    this.createSessionsTable("sessions_next");
    const adapterExpression = columns.has("adapter") ? "adapter" : "'ssh-tmux-codex'";
    const telemetryExpression = columns.has("telemetry_json") ? "telemetry_json" : "NULL";
    this.db.exec(`
      INSERT INTO sessions_next (
        id,
        host_id,
        cwd,
        tmux_name,
        name,
        adapter,
        status,
        created_at,
        updated_at,
        exit_code,
        exit_signal,
        error_message,
        telemetry_json
      )
      SELECT
        id,
        host_id,
        cwd,
        tmux_name,
        name,
        ${adapterExpression},
        CASE status
          WHEN 'recoverable' THEN 'stale'
          WHEN 'creating' THEN 'connecting'
          ELSE status
        END,
        created_at,
        updated_at,
        exit_code,
        exit_signal,
        error_message,
        ${telemetryExpression}
      FROM sessions
      WHERE status IN ('creating', 'connecting', 'connected', 'detached', 'recoverable', 'stale', 'exited', 'error');

      DROP TABLE sessions;
      ALTER TABLE sessions_next RENAME TO sessions;
    `);
  }

  private createSessionsTable(tableName: string): void {
    this.db.exec(`
      CREATE TABLE ${tableName} (
        id TEXT PRIMARY KEY,
        host_id TEXT NOT NULL,
        cwd TEXT NOT NULL,
        tmux_name TEXT NOT NULL,
        name TEXT NOT NULL,
        adapter TEXT NOT NULL,
        status TEXT NOT NULL CHECK (
          status IN (
            'connecting',
            'connected',
            'saving-resume',
            'detached',
            'stale',
            'exited',
            'error',
            'deleted'
          )
        ),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        exit_code INTEGER,
        exit_signal TEXT,
        error_message TEXT
        ,telemetry_json TEXT
      ) STRICT;
    `);
  }

  private migrateResumeMemoryTable(): void {
    if (!this.tableExists("codex_resume_memory")) {
      this.createResumeMemoryTable();
      return;
    }
    const columns = this.tableColumns("codex_resume_memory");
    this.addColumnIfMissing(columns, "codex_resume_memory", "resume_arg_preview", "TEXT");
    this.addColumnIfMissing(columns, "codex_resume_memory", "display_resume_command", "TEXT");
    this.addColumnIfMissing(columns, "codex_resume_memory", "source_session_id", "TEXT");
    this.addColumnIfMissing(columns, "codex_resume_memory", "codex_command", "TEXT");
    this.addColumnIfMissing(columns, "codex_resume_memory", "strategy", "TEXT NOT NULL DEFAULT 'session-id'");
    this.addColumnIfMissing(columns, "codex_resume_memory", "saved_at", "TEXT");
    this.addColumnIfMissing(columns, "codex_resume_memory", "reason", "TEXT");
    this.addColumnIfMissing(columns, "codex_resume_memory", "source", "TEXT NOT NULL DEFAULT 'captured'");
    this.addColumnIfMissing(columns, "codex_resume_memory", "note", "TEXT");
    this.addColumnIfMissing(columns, "codex_resume_memory", "imported_at", "TEXT");
    this.db.exec(`
      UPDATE codex_resume_memory
      SET strategy = 'unavailable'
      WHERE status IN ('not-captured', 'forgotten');
    `);
  }

  private createResumeMemoryTable(): void {
    this.db.exec(`
      CREATE TABLE codex_resume_memory (
        id TEXT PRIMARY KEY,
        host_id TEXT NOT NULL,
        cwd TEXT NOT NULL,
        session_name TEXT NOT NULL,
        strategy TEXT NOT NULL CHECK (
          strategy IN (
            'session-id',
            'last-in-cwd',
            'unavailable'
          )
        ),
        resume_arg TEXT,
        resume_arg_preview TEXT,
        display_resume_command TEXT,
        captured_at TEXT,
        saved_at TEXT,
        source_session_id TEXT,
        tmux_name TEXT,
        codex_command TEXT,
        source TEXT NOT NULL DEFAULT 'captured' CHECK (
          source IN (
            'captured',
            'external-import',
            'manual-ui',
            'manual-cli'
          )
        ),
        note TEXT,
        imported_at TEXT,
        status TEXT NOT NULL CHECK (
          status IN (
            'available',
            'not-captured',
            'forgotten'
          )
        ),
        reason TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(host_id, cwd, session_name)
      ) STRICT;
    `);
  }

  private migrateAuditTable(): void {
    if (!this.tableExists("audit_events")) {
      this.createAuditTable();
      return;
    }

    const columns = this.tableColumns("audit_events");
    if (!columns.has("adapter")) {
      this.db.exec("ALTER TABLE audit_events ADD COLUMN adapter TEXT;");
    }
    if (!columns.has("result")) {
      this.db.exec("ALTER TABLE audit_events ADD COLUMN result TEXT NOT NULL DEFAULT 'success';");
    }
  }

  private createAuditTable(): void {
    this.db.exec(`
      CREATE TABLE audit_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp TEXT NOT NULL,
        type TEXT NOT NULL,
        actor TEXT NOT NULL,
        session_id TEXT,
        host_id TEXT,
        cwd TEXT,
        adapter TEXT,
        result TEXT NOT NULL,
        metadata_json TEXT
      ) STRICT;
    `);
  }

  private createIndexes(): void {
    this.db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_host_tmux
        ON sessions(host_id, tmux_name);

      CREATE INDEX IF NOT EXISTS idx_sessions_status_updated
        ON sessions(status, updated_at);

      CREATE INDEX IF NOT EXISTS idx_resume_memory_key
        ON codex_resume_memory(host_id, cwd, session_name, status);

      CREATE INDEX IF NOT EXISTS idx_resume_memory_updated
        ON codex_resume_memory(status, updated_at);

      CREATE INDEX IF NOT EXISTS idx_audit_events_session_time
        ON audit_events(session_id, timestamp);

      CREATE INDEX IF NOT EXISTS idx_audit_events_type_time
        ON audit_events(type, timestamp);

      CREATE INDEX IF NOT EXISTS idx_audit_events_result_time
        ON audit_events(result, timestamp);
    `);
  }

  private tableExists(tableName: string): boolean {
    return this.db.prepare<[string], { name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?"
    ).get(tableName) !== undefined;
  }

  private tableColumns(tableName: string): Set<string> {
    const rows = this.db.prepare<[], { name: string }>(`PRAGMA table_info(${tableName})`).all();
    return new Set(rows.map((row) => row.name));
  }

  private addColumnIfMissing(columns: Set<string>, tableName: string, columnName: string, definition: string): void {
    if (columns.has(columnName)) return;
    this.db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${definition};`);
    columns.add(columnName);
  }

  private chmodDatabaseFiles(): void {
    for (const filePath of [this.resolvedPath, `${this.resolvedPath}-wal`, `${this.resolvedPath}-shm`]) {
      if (fs.existsSync(filePath)) fs.chmodSync(filePath, 0o600);
    }
  }
}

function parseTelemetry(value: string | null): SessionTelemetrySummary | undefined {
  if (!value) return undefined;
  try {
    const telemetry = JSON.parse(value) as Partial<SessionTelemetrySummary>;
    if (!telemetry || typeof telemetry !== "object") return undefined;
    if (!["unavailable", "connecting", "connected", "disconnected"].includes(String(telemetry.state))) return undefined;
    return telemetry as SessionTelemetrySummary;
  } catch {
    return undefined;
  }
}
