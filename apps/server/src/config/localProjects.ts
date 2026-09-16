import fs from "node:fs";
import path from "node:path";
import type { LocalProjectSummary } from "@promptopus/shared/protocol";
import type { HostRegistry } from "./hostRegistry.js";
import { isLocalPathAllowed, normalizeLocalPath } from "../utils/safeNames.js";

export function listLocalProjects(roots: string[], hostRegistry: HostRegistry): LocalProjectSummary[] {
  const projects: LocalProjectSummary[] = [];
  const normalizedRoots = roots.map((root) => normalizeLocalPath(root));

  for (const root of normalizedRoots) {
    if (!fs.existsSync(root)) continue;
    const rootStats = fs.lstatSync(root);
    if (!rootStats.isDirectory() || rootStats.isSymbolicLink()) continue;

    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      if (!entry.isDirectory()) continue;
      const absolutePath = path.join(root, entry.name);
      const stats = fs.lstatSync(absolutePath);
      if (!stats.isDirectory() || stats.isSymbolicLink()) continue;
      projects.push({
        name: entry.name,
        absolutePath,
        root,
        allowlisted: hostRegistry.listConfigs().some((host) =>
          host.adapter === "local-tmux-codex" &&
          isLocalPathAllowed(absolutePath, host.allowedCwds)
        )
      });
    }
  }

  return projects.sort((left, right) => left.name.localeCompare(right.name));
}
