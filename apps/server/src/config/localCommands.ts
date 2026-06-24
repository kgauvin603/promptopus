import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseCodexCommand } from "../utils/safeNames.js";

export interface LocalCommandResolution {
  executable: string;
  args: string[];
  pathEnv: string;
  searchPaths: string[];
}

export function localSearchPaths(extraPath = ""): string[] {
  const home = os.homedir();
  const candidates = [
    ...extraPath.split(":"),
    process.env.PATH ?? "",
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
    path.join(home, ".local", "bin"),
    path.join(home, "bin")
  ].flatMap((entry) => entry.split(":"));

  return [...new Set(candidates.map((entry) => entry.trim()).filter(Boolean))];
}

export function localPathEnv(extraPath = ""): string {
  return localSearchPaths(extraPath).join(":");
}

export function resolveLocalExecutable(nameOrPath: string, extraPath = ""): string | null {
  if (nameOrPath.startsWith("/")) return isExecutableFile(nameOrPath) ? nameOrPath : null;
  if (nameOrPath.includes("/")) return null;
  for (const dir of localSearchPaths(extraPath)) {
    const candidate = path.join(dir, nameOrPath);
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

export function resolveTmuxExecutable(extraPath = ""): string | null {
  return resolveLocalExecutable("tmux", extraPath);
}

export function resolveCodexCommand(codexCommand: string, extraPath = ""): LocalCommandResolution | null {
  const argv = parseCodexCommand(codexCommand);
  const executable = argv[0];
  if (!executable) throw new Error("codexCommand executable is required");
  const resolved = resolveLocalExecutable(executable, extraPath);
  if (!resolved) return null;
  return {
    executable: resolved,
    args: argv.slice(1),
    pathEnv: localPathEnv(extraPath),
    searchPaths: localSearchPaths(extraPath)
  };
}

export function localCommandEnv(extraPath = ""): NodeJS.ProcessEnv {
  return {
    ...process.env,
    PATH: localPathEnv(extraPath),
    TERM: "xterm-256color"
  };
}

function isExecutableFile(file: string): boolean {
  try {
    const stats = fs.statSync(file);
    if (!stats.isFile()) return false;
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}
