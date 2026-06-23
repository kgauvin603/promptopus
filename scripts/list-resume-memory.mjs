#!/usr/bin/env node
import { findRepoRoot } from "./lib/local-config.mjs";
import { openResumeDb } from "./lib/resume-memory.mjs";

const root = findRepoRoot();
const db = openResumeDb(root);
try {
  const rows = db.prepare(`
    SELECT
      id,
      host_id,
      cwd,
      session_name,
      strategy,
      resume_arg_preview,
      display_resume_command,
      source,
      note,
      imported_at,
      status,
      updated_at
    FROM codex_resume_memory
    WHERE status IN ('available', 'not-captured')
    ORDER BY updated_at DESC
  `).all();

  if (rows.length === 0) {
    console.log("No saved Codex resume memory.");
    process.exit(0);
  }

  for (const row of rows) {
    console.log(`${row.status} ${row.id}`);
    console.log(`  key: ${row.host_id} | ${row.cwd} | ${row.session_name}`);
    console.log(`  strategy: ${row.strategy}`);
    console.log(`  source: ${row.source ?? "captured"}`);
    if (row.resume_arg_preview) console.log(`  resume preview: ${row.resume_arg_preview}`);
    if (row.display_resume_command) console.log(`  display command: ${redactDisplayCommand(row.display_resume_command)}`);
    if (row.note) console.log(`  note: ${row.note}`);
    if (row.imported_at) console.log(`  imported: ${row.imported_at}`);
    console.log(`  updated: ${row.updated_at}`);
  }
} finally {
  db.close();
}

function redactDisplayCommand(command) {
  return command.replace(/\b([0-9a-f]{8})-[0-9a-f-]+([0-9a-f]{4})\b/gi, "$1...$2");
}
