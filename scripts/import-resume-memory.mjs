#!/usr/bin/env node
import {
  defaultPaths,
  findRepoRoot,
  optionalString,
  parseArgs,
  readJsonFile,
  requireString
} from "./lib/local-config.mjs";
import {
  assertAllowedTargetCwd,
  normalizeResumeSessionName,
  openResumeDb,
  parseExternalCodexSessionId,
  previewResumeArg,
  resumeMemoryId
} from "./lib/resume-memory.mjs";

const root = findRepoRoot();
const paths = defaultPaths(root);
const args = parseArgs(process.argv.slice(2));

const target = requireString(args, "target");
const requestedCwd = requireString(args, "cwd");
const sessionName = normalizeResumeSessionName(requireString(args, "name"));
const sessionId = parseExternalCodexSessionId(optionalString(args, "session-id") ?? optionalString(args, "resume-command"));
const note = optionalString(args, "note", "");
const overwrite = args.get("overwrite") === true || args.get("overwrite") === "true";

const registry = readJsonFile(paths.hostsFile, { hosts: [] });
const hosts = Array.isArray(registry.hosts) ? registry.hosts : [];
const host = hosts.find((candidate) => candidate.id === target);
if (!host) throw new Error(`Unknown target: ${target}`);
if (host.enabled === false) throw new Error(`Target is disabled: ${target}`);
if (!Array.isArray(host.allowedCwds) || host.allowedCwds.length === 0) throw new Error(`Target has no allowed cwd list: ${target}`);
const cwd = assertAllowedTargetCwd(host, requestedCwd);

const now = new Date().toISOString();
const id = resumeMemoryId({ hostId: target, cwd, sessionName });
const db = openResumeDb(root);
try {
  const existing = db.prepare(`
    SELECT id, status FROM codex_resume_memory
    WHERE host_id = ? AND cwd = ? AND session_name = ?
    LIMIT 1
  `).get(target, cwd, sessionName);
  if (existing?.status === "available" && !overwrite) {
    throw new Error("Resume memory already exists for this target, cwd, and session name. Re-run with --overwrite to replace it.");
  }

  db.prepare(`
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
      'session-id',
      @resumeArg,
      @resumeArgPreview,
      @displayResumeCommand,
      NULL,
      NULL,
      NULL,
      NULL,
      @codexCommand,
      'external-import',
      @note,
      @importedAt,
      'available',
      NULL,
      @createdAt,
      @updatedAt
    )
    ON CONFLICT(host_id, cwd, session_name) DO UPDATE SET
      strategy = excluded.strategy,
      resume_arg = excluded.resume_arg,
      resume_arg_preview = excluded.resume_arg_preview,
      display_resume_command = excluded.display_resume_command,
      captured_at = NULL,
      saved_at = NULL,
      source_session_id = NULL,
      tmux_name = NULL,
      codex_command = excluded.codex_command,
      source = excluded.source,
      note = excluded.note,
      imported_at = excluded.imported_at,
      status = excluded.status,
      reason = NULL,
      updated_at = excluded.updated_at
  `).run({
    id: existing?.id ?? id,
    hostId: target,
    cwd,
    sessionName,
    resumeArg: sessionId,
    resumeArgPreview: previewResumeArg(sessionId),
    displayResumeCommand: `codex resume ${sessionId}`,
    codexCommand: host.codexCommand ?? "codex",
    note: note.trim() || null,
    importedAt: now,
    createdAt: now,
    updatedAt: now
  });
} finally {
  db.close();
}

console.log("Imported external Codex resume memory.");
console.log(`  key: ${target} | ${cwd} | ${sessionName}`);
console.log(`  command: codex resume ${sessionId}`);
console.log(`  preview: ${previewResumeArg(sessionId)}`);
