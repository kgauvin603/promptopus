import fs from "node:fs";
import path from "node:path";

export interface TraceRecord {
  sessionId: string;
  adapter: "local" | "ssh";
  method: string;
  threadId?: string;
  turnId?: string;
  turnStatus?: string;
  itemType?: string;
  activeContextTokens?: number;
  modelContextWindow?: number;
  cumulativeTokens?: number;
  state?: string;
  accepted?: boolean;
  rejectionReason?: string;
  error?: string;
}

/** Only allowlisted scalar fields enter this writer. Raw protocol payloads never do. */
export class SessionTrace {
  constructor(private readonly directory: string, private readonly maxBytes: number, private readonly retentionDays: number) {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  }

  write(record: TraceRecord): void {
    try {
      if (!/^[A-Za-z0-9_-]{8,128}$/.test(record.sessionId)) return;
      const file = path.join(this.directory, `${record.sessionId}.jsonl`);
      const archived = path.join(this.directory, `${record.sessionId}.1.jsonl`);
      const now = new Date().toISOString();
      const safe: Record<string, string | number | boolean> = { timestamp: now, sessionId: record.sessionId, adapter: record.adapter, method: /^[A-Za-z0-9_/-]{1,80}$/.test(record.method) ? record.method : "unknown" };
      for (const key of ["threadId", "turnId", "turnStatus", "itemType", "state", "rejectionReason"] as const) {
        const value = record[key];
        if (typeof value === "string" && /^[A-Za-z0-9_:/.-]{1,128}$/.test(value)) safe[key] = value;
      }
      for (const key of ["activeContextTokens", "modelContextWindow", "cumulativeTokens"] as const) {
        const value = record[key];
        if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) safe[key] = value;
      }
      if (record.accepted !== undefined) safe.accepted = record.accepted;
      if (record.error) safe.error = "Telemetry operation failed";
      const line = `${JSON.stringify(safe)}\n`;
      if (fs.existsSync(file) && fs.statSync(file).size + Buffer.byteLength(line) > this.maxBytes) fs.renameSync(file, archived);
      fs.appendFileSync(file, line, { encoding: "utf8", mode: 0o600 });
      this.prune();
    } catch { /* Tracing must not affect the terminal. */ }
  }

  private prune(): void {
    const cutoff = Date.now() - this.retentionDays * 86_400_000;
    for (const name of fs.readdirSync(this.directory)) {
      if (!/^[A-Za-z0-9_-]{8,128}(?:\.1)?\.jsonl$/.test(name)) continue;
      const file = path.join(this.directory, name);
      if (fs.statSync(file).mtimeMs < cutoff) fs.unlinkSync(file);
    }
  }
}

export function createSessionTrace(directory: string, maxBytes: number, retentionDays: number): SessionTrace | undefined {
  try {
    return new SessionTrace(directory, maxBytes, retentionDays);
  } catch {
    console.warn("Promptopus trace directory is unavailable; terminal sessions will continue.");
    return undefined;
  }
}
