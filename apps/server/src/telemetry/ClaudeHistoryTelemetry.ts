import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export interface ClaudeHistorySnapshot {
  sessionId: string;
  completedTurns: number;
  completedTurnKeys: string[];
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  cumulativeTokens?: number;
  activeContextTokens?: number;
  updatedAt?: string;
}

export interface ClaudeHistoryTelemetryOptions {
  claudeSessionId: string;
  cwd: string;
  read?: () => Promise<string | null>;
  onUpdate: (snapshot: ClaudeHistorySnapshot) => void;
  onState: (state: "connecting" | "connected" | "unavailable", reason?: string) => void;
  intervalMs?: number;
}

/**
 * Claude Code writes each persisted interactive session to a local JSONL file.
 * This collector reads only event metadata and usage counters; message content
 * never crosses this boundary or enters Promptopus storage.
 */
export function startClaudeHistoryTelemetry(options: ClaudeHistoryTelemetryOptions): () => void {
  let stopped = false;
  let running = false;
  const read = options.read ?? (() => fs.readFile(claudeHistoryPath(options.cwd, options.claudeSessionId), "utf8").catch((error: NodeJS.ErrnoException) => error.code === "ENOENT" ? null : Promise.reject(error)));
  const poll = async () => {
    if (stopped || running) return;
    running = true;
    try {
      const text = await read();
      if (text === null) {
        options.onState("connecting", "Waiting for Claude Code to create its persisted session history.");
        return;
      }
      const snapshot = parseClaudeHistory(text, options.claudeSessionId);
      options.onUpdate(snapshot);
      options.onState("connected");
    } catch {
      options.onState("unavailable", "Claude Code history could not be read.");
    } finally {
      running = false;
    }
  };
  void poll();
  const timer = setInterval(() => void poll(), options.intervalMs ?? 2_000);
  timer.unref();
  return () => { stopped = true; clearInterval(timer); };
}

export function claudeHistoryPath(cwd: string, sessionId: string, homeDirectory = os.homedir()): string {
  if (!isUuid(sessionId)) throw new Error("Invalid Claude session id");
  const projectDirectory = cwd.replaceAll("/", "-");
  return path.join(homeDirectory, ".claude", "projects", projectDirectory, `${sessionId.toLowerCase()}.jsonl`);
}

export function parseClaudeHistory(text: string, expectedSessionId: string): ClaudeHistorySnapshot {
  if (!isUuid(expectedSessionId)) throw new Error("Invalid Claude session id");
  const usageByEvent = new Map<string, { input: number; cached: number; output: number; timestamp?: string; completed: boolean }>();
  for (const line of text.split("\n")) {
    if (line.length === 0 || line.length > 1_000_000) continue;
    let entry: unknown;
    try { entry = JSON.parse(line); } catch { continue; }
    if (!isObject(entry) || entry.type !== "assistant" || entry.sessionId !== expectedSessionId || !isObject(entry.message) || !isObject(entry.message.usage)) continue;
    const id = typeof entry.uuid === "string" && /^[0-9a-f-]{8,64}$/i.test(entry.uuid) ? entry.uuid : undefined;
    if (!id) continue;
    const usage = entry.message.usage;
    const input = nonNegativeInteger(usage.input_tokens) ?? 0;
    const cached = (nonNegativeInteger(usage.cache_read_input_tokens) ?? 0) + (nonNegativeInteger(usage.cache_creation_input_tokens) ?? 0);
    const output = nonNegativeInteger(usage.output_tokens) ?? 0;
    usageByEvent.set(id, { input, cached, output, ...(typeof entry.timestamp === "string" ? { timestamp: entry.timestamp } : {}), completed: entry.message.stop_reason === "end_turn" });
  }
  const events = [...usageByEvent.entries()];
  const latest = events.at(-1)?.[1];
  const completed = events.filter(([, event]) => event.completed);
  return {
    sessionId: expectedSessionId.toLowerCase(),
    completedTurns: completed.length,
    completedTurnKeys: completed.slice(-256).map(([id]) => `${expectedSessionId}:${id}`),
    ...(latest ? { inputTokens: latest.input, cachedInputTokens: latest.cached, outputTokens: latest.output, activeContextTokens: latest.input + latest.cached, updatedAt: latest.timestamp } : {}),
    cumulativeTokens: events.reduce((total, [, event]) => total + event.input + event.cached + event.output, 0)
  };
}

function isObject(value: unknown): value is Record<string, unknown> { return typeof value === "object" && value !== null; }
function nonNegativeInteger(value: unknown): number | undefined { return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined; }
function isUuid(value: string): boolean { return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value); }
