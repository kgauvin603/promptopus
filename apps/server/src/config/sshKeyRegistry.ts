import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { z } from "zod";
import type { SshKeySummary } from "@promptopus/shared/protocol";
import { assertSafeSlug, assertSafeUploadFilename, sanitizeId } from "../utils/safeNames.js";

export const DEFAULT_SSH_KEY_REGISTRY_FILE = "./config/ssh-keys.local.json";
export const DEFAULT_MANAGED_SSH_KEY_DIR = "./.local/ssh-keys";
export const SSH_PRIVATE_KEY_MAX_BYTES = 128 * 1024;

const SshKeyEntrySchema = z.object({
  id: z.string().regex(/^(?!-)[a-z0-9][a-z0-9_.-]{0,63}$/),
  label: z.string().min(1).max(120),
  path: z.string().min(1),
  enabled: z.boolean().default(true),
  createdAt: z.string().datetime(),
  fingerprint: z.string().min(1).nullable().optional(),
  comment: z.string().max(240).optional(),
  managed: z.boolean().default(true)
});

const SshKeyRegistryFileSchema = z.object({
  keys: z.array(SshKeyEntrySchema).default([])
});

export type SshKeyConfig = z.infer<typeof SshKeyEntrySchema>;

export interface ImportSshKeyInput {
  id?: string;
  label: string;
  privateKey: Buffer;
  originalFilename?: string;
  comment?: string;
}

export class SshKeyRegistry {
  private readonly byId = new Map<string, SshKeyConfig>();
  private readonly registryPath: string;
  private readonly managedDir: string;

  private constructor(private readonly repoRoot: string, registryFile: string, keys: SshKeyConfig[]) {
    this.registryPath = path.resolve(repoRoot, registryFile);
    this.managedDir = path.resolve(repoRoot, DEFAULT_MANAGED_SSH_KEY_DIR);
    ensurePrivateDirectory(this.managedDir);

    for (const key of keys) {
      if (this.byId.has(key.id)) throw new Error(`Duplicate SSH key id: ${key.id}`);
      this.validateEntry(key);
      this.byId.set(key.id, key);
    }
  }

  static load(registryFile: string, repoRoot: string): SshKeyRegistry {
    const registryPath = path.resolve(repoRoot, registryFile);
    ensurePrivateDirectory(path.resolve(repoRoot, DEFAULT_MANAGED_SSH_KEY_DIR));
    ensureRegistryFile(registryPath);

    let data: unknown;
    try {
      data = JSON.parse(fs.readFileSync(registryPath, "utf8")) as unknown;
    } catch (error) {
      throw new Error(`Invalid SSH key registry JSON at ${registryPath}: ${error instanceof Error ? error.message : String(error)}`);
    }

    const result = SshKeyRegistryFileSchema.safeParse(data);
    if (!result.success) {
      throw new Error(formatKeyRegistryError(registryPath, result.error));
    }

    return new SshKeyRegistry(repoRoot, registryFile, result.data.keys);
  }

  list(): SshKeySummary[] {
    return [...this.byId.values()].map((key) => this.toSummary(key));
  }

  get(id: string): SshKeyConfig | undefined {
    assertSafeSlug(id, "SSH key id");
    return this.byId.get(id);
  }

  getEnabled(id: string): SshKeyConfig {
    const key = this.get(id);
    if (!key) throw new Error(`Unknown SSH key id: ${id}`);
    if (!key.enabled) throw new Error(`SSH key is disabled: ${id}`);
    this.validateEntry(key);
    return key;
  }

  resolveKeyPath(id: string): string {
    return this.resolveEntryPath(this.getEnabled(id));
  }

  importManagedKey(input: ImportSshKeyInput): SshKeySummary {
    const label = input.label.trim();
    if (label.length === 0) throw new Error("SSH key label is required");
    if (input.originalFilename) assertSafeUploadFilename(input.originalFilename);
    assertPrivateKeyBuffer(input.privateKey);

    const id = this.nextKeyId(label, input.originalFilename, input.id);
    const keyPath = path.resolve(this.repoRoot, DEFAULT_MANAGED_SSH_KEY_DIR, `${id}.key`);
    assertPathInside(this.managedDir, keyPath, "managed SSH key path");
    ensurePrivateDirectory(this.managedDir);

    if (fs.existsSync(keyPath)) throw new Error(`Managed SSH key file already exists for id: ${id}`);
    const fd = fs.openSync(keyPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
    try {
      fs.writeFileSync(fd, input.privateKey);
    } finally {
      fs.closeSync(fd);
    }
    fs.chmodSync(keyPath, 0o600);
    assertRegularFileNotSymlink(keyPath, "Managed SSH key");

    const createdAt = new Date().toISOString();
    const key: SshKeyConfig = {
      id,
      label,
      path: keyPath,
      enabled: true,
      createdAt,
      fingerprint: computePrivateKeyFingerprint(keyPath),
      ...(input.comment?.trim() ? { comment: input.comment.trim().slice(0, 240) } : {}),
      managed: true
    };
    this.byId.set(id, key);
    this.save();
    return this.toSummary(key);
  }

  delete(id: string): SshKeySummary {
    const key = this.get(id);
    if (!key) throw new Error(`Unknown SSH key id: ${id}`);
    const summary = this.toSummary(key);

    if (key.managed) {
      const keyPath = this.resolveEntryPath(key);
      assertPathInside(this.managedDir, keyPath, "managed SSH key path");
      assertRegularFileNotSymlink(keyPath, "Managed SSH key");
      fs.unlinkSync(keyPath);
    }

    this.byId.delete(id);
    this.save();
    return summary;
  }

  private validateEntry(key: SshKeyConfig): void {
    assertSafeSlug(key.id, "SSH key id");
    if (key.label.trim().length === 0) throw new Error(`SSH key ${key.id} label is required`);

    const resolved = this.resolveEntryPath(key);
    if (key.managed) {
      assertPathInside(this.managedDir, resolved, `managed SSH key ${key.id}`);
    }
    assertRegularFileNotSymlink(resolved, `SSH key ${key.id}`);
    const stats = fs.statSync(resolved);
    if (stats.size <= 0) throw new Error(`SSH key ${key.id} is empty`);
    if (stats.size > SSH_PRIVATE_KEY_MAX_BYTES) throw new Error(`SSH key ${key.id} exceeds ${SSH_PRIVATE_KEY_MAX_BYTES} bytes`);
  }

  private resolveEntryPath(key: SshKeyConfig): string {
    const resolved = path.isAbsolute(key.path)
      ? path.resolve(key.path)
      : path.resolve(this.repoRoot, key.path);
    if (key.managed) assertPathInside(this.managedDir, resolved, `managed SSH key ${key.id}`);
    return resolved;
  }

  private nextKeyId(label: string, originalFilename?: string, requestedId?: string): string {
    if (requestedId) {
      const id = sanitizeId(requestedId, "");
      assertSafeSlug(id, "SSH key id");
      if (this.byId.has(id)) throw new Error(`SSH key id already exists: ${id}`);
      return id;
    }

    const base = sanitizeId(label, "ssh-key").slice(0, 42);
    if (!this.byId.has(base)) return base;

    const filenameStem = originalFilename
      ? path.basename(originalFilename).replace(/\.[A-Za-z0-9]+$/, "")
      : "";
    const preferred = sanitizeId(filenameStem, "");
    if (preferred && !this.byId.has(preferred)) return preferred.slice(0, 63);

    for (let attempt = 0; attempt < 8; attempt += 1) {
      const suffix = randomBytes(3).toString("hex");
      const id = `${base}-${suffix}`.slice(0, 63);
      if (!this.byId.has(id)) return id;
    }
    throw new Error("Unable to generate unique SSH key id");
  }

  private toSummary(key: SshKeyConfig): SshKeySummary {
    return {
      id: key.id,
      label: key.label,
      enabled: key.enabled,
      createdAt: key.createdAt,
      fingerprint: key.fingerprint ?? null,
      ...(key.comment ? { comment: key.comment } : {}),
      managed: key.managed
    };
  }

  private save(): void {
    ensureDirectoryNotSymlink(path.dirname(this.registryPath));
    const keys = [...this.byId.values()].sort((a, b) => a.id.localeCompare(b.id));
    fs.writeFileSync(this.registryPath, `${JSON.stringify({ keys }, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    fs.chmodSync(this.registryPath, 0o600);
  }
}

export function assertPrivateKeyBuffer(buffer: Buffer): void {
  if (buffer.byteLength === 0) throw new Error("SSH private key file is empty");
  if (buffer.byteLength > SSH_PRIVATE_KEY_MAX_BYTES) {
    throw new Error(`SSH private key file exceeds ${SSH_PRIVATE_KEY_MAX_BYTES} bytes`);
  }
  const text = buffer.toString("utf8", 0, Math.min(buffer.byteLength, 4096));
  if (text.includes("\u0000")) throw new Error("SSH private key file contains null bytes");
  if (!text.includes("PRIVATE KEY")) throw new Error("SSH private key file does not look like a private key");
}

export function assertPathInside(parent: string, candidate: string, label: string): void {
  const relative = path.relative(parent, candidate);
  if (relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))) return;
  throw new Error(`${label} must stay inside ${parent}`);
}

export function computePrivateKeyFingerprint(keyPath: string): string | null {
  try {
    assertRegularFileNotSymlink(keyPath, "SSH private key");
    const publicKey = spawnSync("ssh-keygen", ["-y", "-P", "", "-f", keyPath], {
      encoding: "utf8",
      input: "",
      timeout: 3_000,
      maxBuffer: 64 * 1024
    });
    if (publicKey.status !== 0 || !publicKey.stdout.trim()) return null;

    const fingerprint = spawnSync("ssh-keygen", ["-lf", "-"], {
      encoding: "utf8",
      input: publicKey.stdout,
      timeout: 3_000,
      maxBuffer: 64 * 1024
    });
    if (fingerprint.status !== 0 || !fingerprint.stdout.trim()) return null;
    const parts = fingerprint.stdout.trim().split(/\s+/);
    return parts[1] ?? null;
  } catch {
    return null;
  }
}

function ensureRegistryFile(registryPath: string): void {
  ensureDirectoryNotSymlink(path.dirname(registryPath));
  if (fs.existsSync(registryPath)) {
    assertRegularFileNotSymlink(registryPath, "SSH key registry");
    fs.chmodSync(registryPath, 0o600);
    return;
  }
  fs.writeFileSync(registryPath, `${JSON.stringify({ keys: [] }, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
}

function ensurePrivateDirectory(dir: string): void {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const stats = fs.lstatSync(dir);
  if (stats.isSymbolicLink()) throw new Error(`Refusing to use symlinked directory: ${dir}`);
  if (!stats.isDirectory()) throw new Error(`Expected directory: ${dir}`);
  fs.chmodSync(dir, 0o700);
}

function ensureDirectoryNotSymlink(dir: string): void {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const stats = fs.lstatSync(dir);
  if (stats.isSymbolicLink()) throw new Error(`Refusing to use symlinked directory: ${dir}`);
  if (!stats.isDirectory()) throw new Error(`Expected directory: ${dir}`);
}

function assertRegularFileNotSymlink(filePath: string, label: string): void {
  const stats = fs.lstatSync(filePath);
  if (stats.isSymbolicLink()) throw new Error(`${label} must not be a symlink`);
  if (!stats.isFile()) throw new Error(`${label} must be a regular file`);
}

function formatKeyRegistryError(file: string, error: z.ZodError): string {
  const details = error.issues.map((issue) => {
    const key = issue.path.join(".") || "keys";
    return `- ${key}: ${issue.message}`;
  });
  return [
    `Invalid SSH key registry: ${file}`,
    ...details
  ].join("\n");
}
