import fs from "node:fs";
import path from "node:path";
import type { SavedSpecificationSummary, SessionSummary } from "@promptopus/shared/protocol";
import type { HostRegistry } from "../config/hostRegistry.js";

export interface SaveSpecificationInput {
  session: SessionSummary;
  prompt: string;
  destinationDirectory: string;
  filename: string;
  actor: string;
}

export class SpecificationFileService {
  constructor(private readonly hostRegistry: HostRegistry) {}

  save(input: SaveSpecificationInput): SavedSpecificationSummary {
    const host = this.hostRegistry.getEnabled(input.session.hostId);
    if (host.adapter !== "local-tmux-codex") {
      throw new Error("Save to project is currently supported only for local Mac project sessions.");
    }
    if (typeof input.prompt !== "string" || input.prompt.trim().length === 0) {
      throw new Error("Prompt data is required before saving a specification.");
    }
    if (input.prompt.includes("\u0000")) {
      throw new Error("Prompt data cannot contain null bytes.");
    }

    const projectRoot = this.hostRegistry.assertAllowedCwd(host, input.session.cwd);
    const rootReal = fs.realpathSync(projectRoot);
    const destinationRelative = normalizeRelativeDirectory(input.destinationDirectory);
    const safeFilename = safeSpecificationFilename(input.filename);
    const destination = path.resolve(rootReal, destinationRelative);

    fs.mkdirSync(destination, { recursive: true, mode: 0o700 });
    const destinationReal = fs.realpathSync(destination);
    assertInside(rootReal, destinationReal, "destination directory");

    const finalPath = uniquePath(destinationReal, safeFilename);
    assertInside(rootReal, finalPath, "specification file");

    const createdAt = new Date().toISOString();
    const body = specificationMarkdown({
      prompt: input.prompt,
      createdAt,
      session: input.session,
      actor: input.actor
    });
    const expectedBytes = Buffer.byteLength(body, "utf8");
    const tempPath = path.join(destinationReal, `.${path.basename(finalPath)}.${process.pid}.${Date.now()}.tmp`);

    try {
      fs.writeFileSync(tempPath, body, { encoding: "utf8", mode: 0o600, flag: "wx" });
      fs.linkSync(tempPath, finalPath);
    } finally {
      fs.rmSync(tempPath, { force: true });
    }

    const stat = fs.statSync(finalPath);
    if (!stat.isFile()) throw new Error("Saved specification verification failed: destination is not a file.");
    if (stat.size !== expectedBytes) {
      throw new Error(`Saved specification verification failed: expected ${expectedBytes} bytes, wrote ${stat.size} bytes.`);
    }

    return {
      absolutePath: finalPath,
      relativePath: path.relative(rootReal, finalPath).split(path.sep).join("/"),
      bytesWritten: stat.size,
      createdAt
    };
  }
}

function normalizeRelativeDirectory(input: string): string {
  const value = String(input ?? "").trim().replaceAll("\\", "/");
  if (!value) throw new Error("Destination directory is required.");
  if (value.startsWith("/") || value.includes("\u0000") || value.includes("\n") || value.includes("\r")) {
    throw new Error("Destination directory must be a safe project-relative path.");
  }
  const normalized = path.posix.normalize(value);
  if (normalized === "." || normalized.startsWith("../") || normalized === "..") {
    throw new Error("Destination directory cannot escape the project root.");
  }
  return normalized;
}

export function safeSpecificationFilename(input: string): string {
  const value = String(input ?? "").trim();
  if (!value) throw new Error("Filename is required.");
  if (value.includes("/") || value.includes("\\") || value.includes("\u0000") || value.includes("\n") || value.includes("\r")) {
    throw new Error("Filename must not contain path separators or control characters.");
  }
  const cleaned = value
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 120);
  if (!cleaned || cleaned === "." || cleaned === "..") throw new Error("Filename must contain safe characters.");
  return cleaned;
}

function uniquePath(directory: string, filename: string): string {
  const parsed = path.parse(filename);
  const ext = parsed.ext;
  const base = parsed.name || "specification";
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const suffix = attempt === 0 ? "" : `-${attempt + 1}`;
    const candidate = path.join(directory, `${base}${suffix}${ext}`);
    if (!fs.existsSync(candidate)) return candidate;
  }
  throw new Error("Could not allocate a unique specification filename.");
}

function assertInside(root: string, candidate: string, label: string): void {
  const relative = path.relative(root, candidate);
  if (relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))) return;
  throw new Error(`${label} must remain inside the target project root.`);
}

function specificationMarkdown(input: {
  prompt: string;
  createdAt: string;
  session: SessionSummary;
  actor: string;
}): string {
  const normalized = input.prompt.replace(/\r\n?/g, "\n");
  const byteCount = Buffer.byteLength(normalized, "utf8");
  const lineCount = normalized.length === 0 ? 0 : normalized.split("\n").length;
  const estimatedTokens = Math.ceil(normalized.length / 4);
  return [
    "---",
    `createdAt: ${JSON.stringify(input.createdAt)}`,
    `source: ${JSON.stringify("codex-mux Send prompt")}`,
    `targetHostId: ${JSON.stringify(input.session.hostId)}`,
    `targetHostLabel: ${JSON.stringify(input.session.hostLabel)}`,
    `targetCwd: ${JSON.stringify(input.session.cwd)}`,
    `sourceSessionId: ${JSON.stringify(input.session.id)}`,
    `sourceSessionName: ${JSON.stringify(input.session.name)}`,
    `actor: ${JSON.stringify(input.actor)}`,
    `estimatedTokens: ${estimatedTokens}`,
    `characters: ${normalized.length}`,
    `bytes: ${byteCount}`,
    `lines: ${lineCount}`,
    "---",
    "",
    "# Codex Specification",
    "",
    "The metadata above was added by codex-mux and is not part of the user's task specification.",
    "",
    "## Specification",
    "",
    normalized,
    ""
  ].join("\n");
}
