import fs from "node:fs";
import path from "node:path";
import type { AdapterKind } from "@promptopus/shared/protocol";

export type AuditResult = "success" | "failure" | "skipped";

export interface AuditEvent {
  type: string;
  actor: string;
  sessionId?: string;
  hostId?: string;
  cwd?: string;
  adapter?: AdapterKind;
  result: AuditResult;
  metadata?: Record<string, unknown>;
}

export type AuditEventRecord = AuditEvent & {
  timestamp: string;
};

export interface AuditEventSink {
  writeAuditEvent(event: AuditEventRecord): void;
}

export class AuditLog {
  constructor(
    private readonly filePath: string,
    private readonly repoRoot: string,
    private readonly sink?: AuditEventSink
  ) {}

  write(event: AuditEvent): void {
    const resolved = path.resolve(this.repoRoot, this.filePath);
    const dir = path.dirname(resolved);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
    const record: AuditEventRecord = {
      timestamp: new Date().toISOString(),
      ...event
    };
    const line = JSON.stringify(record);
    fs.appendFileSync(resolved, `${line}\n`, { encoding: "utf8", mode: 0o600 });
    fs.chmodSync(resolved, 0o600);
    this.sink?.writeAuditEvent(record);
  }
}
