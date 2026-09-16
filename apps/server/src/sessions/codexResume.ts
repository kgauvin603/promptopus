import crypto from "node:crypto";
import type { CodexResumeMemory, ResumeStrategy } from "@promptopus/shared/protocol";
import { normalizeRemotePath } from "../utils/safeNames.js";

const SAFE_RESUME_ARG = /^[A-Za-z0-9._:/-]{1,200}$/;
const SAFE_EXTERNAL_SESSION_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const RESUME_OUTPUT_BUFFER_BYTES = 64 * 1024;

export interface ParsedCodexResume {
  strategy: Extract<ResumeStrategy, "session-id">;
  resumeArg: string;
  displayResumeCommand: string;
  resumeArgPreview: string;
}

export interface ResumeMemoryKey {
  hostId: string;
  cwd: string;
  sessionName: string;
}

export function parseCodexResumeOutput(output: string): ParsedCodexResume | null {
  const normalized = normalizeTerminalText(output);
  const patterns = [
    /\bcodex\s+resume\s+([A-Za-z0-9._:/-]{1,200})\b/gi,
    /\bresume\s+(?:id|arg)\s*[:=]\s*([A-Za-z0-9._:/-]{1,200})\b/gi
  ];

  for (const pattern of patterns) {
    const matches = [...normalized.matchAll(pattern)];
    for (let index = matches.length - 1; index >= 0; index -= 1) {
      const candidate = matches[index]?.[1];
      const parsed = parseSafeResumeArg(candidate);
      if (parsed) return parsed;
    }
  }

  const lines = normalized.split("\n").map((line) => line.trim()).filter(Boolean);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index];
    if (!line || !/^resume(?:\s+id)?$/i.test(lines[index - 1] ?? "")) continue;
    const parsed = parseSafeResumeArg(line);
    if (parsed) return parsed;
  }

  return null;
}

export function parseSafeResumeArg(value: string | undefined): ParsedCodexResume | null {
  if (!value || !SAFE_RESUME_ARG.test(value)) return null;
  return {
    strategy: "session-id",
    resumeArg: value,
    displayResumeCommand: `codex resume ${value}`,
    resumeArgPreview: previewResumeArg(value)
  };
}

export function parseExternalCodexSessionId(input: string | undefined): ParsedCodexResume {
  const value = input?.trim() ?? "";
  if (value.length === 0) throw new Error("Codex session id is required");
  if (/[\u0000-\u001f\u007f]/.test(value)) throw new Error("Codex session id must not contain control characters");
  if (/[;"'`$|&<>()[\]{}]/.test(value)) throw new Error("Codex session id must not contain shell metacharacters");

  const direct = value.match(SAFE_EXTERNAL_SESSION_UUID);
  if (direct && direct[0] === value) return externalSessionIdToResume(direct[0]);

  const command = value.match(/^codex\s+resume\s+([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i);
  if (command?.[1]) return externalSessionIdToResume(command[1]);

  throw new Error("Codex session id must be a UUID or exactly: codex resume <uuid>");
}

function externalSessionIdToResume(value: string): ParsedCodexResume {
  const normalized = value.toLowerCase();
  return {
    strategy: "session-id",
    resumeArg: normalized,
    displayResumeCommand: `codex resume ${normalized}`,
    resumeArgPreview: previewResumeArg(normalized)
  };
}

export function codexResumeLastMemoryMetadata(): { strategy: Extract<CodexResumeMemory["strategy"], "last-in-cwd">; displayResumeCommand: string } {
  return {
    strategy: "last-in-cwd",
    displayResumeCommand: "codex resume --last"
  };
}

export function appendRollingOutputBuffer(current: string, chunk: string, limitBytes = RESUME_OUTPUT_BUFFER_BYTES): string {
  const combined = current + chunk;
  if (Buffer.byteLength(combined, "utf8") <= limitBytes) return combined;

  let next = combined.slice(Math.max(0, combined.length - limitBytes));
  while (Buffer.byteLength(next, "utf8") > limitBytes && next.length > 0) {
    next = next.slice(1);
  }
  return next;
}

export function normalizeTerminalText(output: string): string {
  return stripAnsi(output)
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/\u001b\[[?=]?[0-9;]*[A-Za-z]/g, "")
    .replace(/[ \t]+\n/g, "\n")
    .trim();
}

export function stripAnsi(value: string): string {
  return value
    .replace(/\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g, "")
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\u001b[()][A-Za-z0-9]/g, "");
}

export function resumeMemoryId(key: ResumeMemoryKey): string {
  return crypto
    .createHash("sha256")
    .update(`${key.hostId}\0${normalizeRemotePath(key.cwd)}\0${key.sessionName.trim()}`)
    .digest("hex")
    .slice(0, 24);
}

export function normalizeResumeSessionName(name: string): string | null {
  const trimmed = name.trim();
  return trimmed.length > 0 ? trimmed.slice(0, 160) : null;
}

export function previewResumeArg(value: string): string {
  if (value.length <= 16) return value;
  return `${value.slice(0, 8)}...${value.slice(-4)}`;
}

export function redactedResumeMetadata(memory: CodexResumeMemory | null | undefined): Record<string, unknown> {
  if (!memory) return {};
  return {
    resumeMemoryId: memory.id,
    status: memory.status,
    strategy: memory.strategy,
    resumeArgPreview: memory.resumeArgPreview,
    source: memory.source,
    sessionName: memory.sessionName,
    reason: memory.reason
  };
}
