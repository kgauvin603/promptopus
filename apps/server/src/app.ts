import fs from "node:fs";
import Fastify from "fastify";
import cors from "@fastify/cors";
import fastifyStatic from "@fastify/static";
import type { AppEnv } from "./config/env.js";
import { HostRegistry, type HostMutationInput } from "./config/hostRegistry.js";
import { listLocalProjects } from "./config/localProjects.js";
import { DEFAULT_SSH_KEY_REGISTRY_FILE, SshKeyRegistry, assertPrivateKeyBuffer } from "./config/sshKeyRegistry.js";
import { OwnerTokenAuth } from "./auth/ownerToken.js";
import { AuditLog } from "./db/auditLog.js";
import { SessionStore } from "./db/sessionStore.js";
import { runHostDiagnostics } from "./diagnostics/hostDiagnostics.js";
import { SessionManager } from "./sessions/SessionManager.js";
import { CodexAppServerAccountUsageProvider } from "./telemetry/CodexAppServerAccountUsageProvider.js";
import { createSessionTrace } from "./telemetry/SessionTrace.js";
import path from "node:path";
import { authorizeUpgrade, createTerminalSocketServer, isAllowedBrowserOrigin } from "./ws/terminalSocket.js";

export async function buildApp(env: AppEnv) {
  const app = Fastify({ logger: true, bodyLimit: 512 * 1024 });
  const sessionStore = new SessionStore(env.CODEX_MUX_DB_FILE, env.repoRoot);
  const auditLog = new AuditLog(env.CODEX_MUX_AUDIT_LOG, env.repoRoot, sessionStore);
  const auth = new OwnerTokenAuth(env.CODEX_MUX_OWNER_TOKEN, (event) => {
    auditLog.write({
      type: "auth.failed",
      actor: "unknown",
      result: "failure",
      metadata: event
    });
  });
  const sshKeyRegistry = SshKeyRegistry.load(env.CODEX_MUX_SSH_KEYS_FILE ?? DEFAULT_SSH_KEY_REGISTRY_FILE, env.repoRoot);
  const hostRegistry = HostRegistry.loadWithOptions(env.CODEX_MUX_HOSTS_FILE, env.repoRoot, {
    enableAppServer: env.enableAppServer,
    enableMockHost: env.enableMockHost,
    localProjectRoots: env.localProjectRoots ?? [],
    sshKeyRegistry
  });
  const trace = env.tracingEnabled ? createSessionTrace(path.join(env.repoRoot, ".local", "traces"), env.PROMPTOPUS_TRACE_MAX_MB * 1024 * 1024, env.PROMPTOPUS_TRACE_RETENTION_DAYS) : undefined;
  const sessionManager = new SessionManager({
    hostRegistry,
    auditLog,
    sessionStore,
    sshBatchMode: env.sshBatchMode,
    maxSessions: env.CODEX_MUX_MAX_SESSIONS,
    maxLiveSessions: env.CODEX_MUX_MAX_LIVE_SESSIONS,
    maxSessionsPerHost: env.CODEX_MUX_MAX_SESSIONS_PER_HOST,
    idleTimeoutMs: env.CODEX_MUX_IDLE_TIMEOUT_MS,
    saveCloseTimeoutMs: env.CODEX_MUX_SAVE_CLOSE_TIMEOUT_MS,
    promptPaste: {
      maxBytes: env.CODEX_MUX_MAX_PROMPT_PASTE_BYTES,
      chunkBytes: env.CODEX_MUX_PROMPT_PASTE_CHUNK_BYTES,
      chunkDelayMs: env.CODEX_MUX_PROMPT_PASTE_CHUNK_DELAY_MS
    },
    promptThresholds: {
      advisoryTokenThreshold: env.CODEX_MUX_PROMPT_ADVISORY_TOKENS,
      strongWarningTokenThreshold: env.CODEX_MUX_PROMPT_STRONG_WARNING_TOKENS,
      confirmationRequiredTokenThreshold: env.CODEX_MUX_PROMPT_CONFIRMATION_TOKENS,
      contextRiskWarningPercent: env.CODEX_MUX_PROMPT_CONTEXT_WARNING_PERCENT,
      contextRiskCriticalPercent: env.CODEX_MUX_PROMPT_CONTEXT_CRITICAL_PERCENT,
      requireConfirmation: env.CODEX_MUX_PROMPT_REQUIRE_CONFIRMATION === "true",
      defaultSpecificationDirectory: env.CODEX_MUX_PROMPT_SPEC_DIRECTORY,
      preferredSpecificationExtension: env.CODEX_MUX_PROMPT_SPEC_EXTENSION
    },
    terminalLayout: {
      terminalHeight: env.PROMPTOPUS_TERMINAL_HEIGHT,
      terminalMaxHeight: env.PROMPTOPUS_TERMINAL_MAX_HEIGHT,
      collapseInactiveSessions: env.collapseInactiveSessions
    },
    localPathExtra: env.CODEX_MUX_LOCAL_PATH_EXTRA,
    codexTui: {
      animations: env.CODEX_MUX_CODEX_TUI_ANIMATIONS,
      pet: env.CODEX_MUX_CODEX_TUI_PET
    },
    usageMetrics: {
      enabled: env.usageMetricsEnabled,
      accountUsageRefreshMinutes: env.accountUsageRefreshMinutes,
      ...(env.usageMetricsEnabled ? { accountUsageProvider: new CodexAppServerAccountUsageProvider() } : {})
    },
    localAppServerTelemetry: env.localAppServerTelemetry,
    turnCountEnabled: env.turnCountEnabled,
    tokenCountEnabled: env.tokenCountEnabled,
    ...(trace ? { trace } : {})
  });
  // Start the one global read without delaying server availability. Failures
  // intentionally surface as Unavailable in the dashboard.
  void sessionManager.refreshAccountUsage();
  const wss = createTerminalSocketServer({
    auth,
    sessionManager,
    publicOrigin: env.CODEX_MUX_PUBLIC_ORIGIN,
    maxInputBytes: env.CODEX_MUX_MAX_INPUT_BYTES,
    maxPromptPasteBytes: env.CODEX_MUX_MAX_PROMPT_PASTE_BYTES,
    logger: app.log
  });

  await app.register(cors, {
    origin: (origin, callback) => {
      callback(null, isAllowedBrowserOrigin(origin, env.CODEX_MUX_PUBLIC_ORIGIN));
    },
    credentials: false
  });

  app.get("/healthz", async () => ({ ok: true, app: "codex-mux", time: new Date().toISOString() }));
  app.get("/api/hosts", { preHandler: auth.requireHttpAuth }, async () => ({ hosts: hostRegistry.list() }));
  app.get("/api/local-projects", { preHandler: auth.requireHttpAuth }, async () => ({
    projects: listLocalProjects(env.localProjectRoots ?? [], hostRegistry)
  }));
  app.post<{ Body: HostMutationInput }>("/api/hosts", { preHandler: auth.requireHttpAuth }, async (request, reply) => {
    try {
      const host = hostRegistry.upsert(request.body);
      return { host };
    } catch (error) {
      reply.code(400);
      return { ok: false, error: safeApiError(error, env.repoRoot) };
    }
  });
  app.put<{ Params: { hostId: string }; Body: HostMutationInput }>("/api/hosts/:hostId", { preHandler: auth.requireHttpAuth }, async (request, reply) => {
    return handleHostSave(request.params.hostId, request.body, reply);
  });
  app.patch<{ Params: { hostId: string }; Body: Partial<HostMutationInput> }>("/api/hosts/:hostId", { preHandler: auth.requireHttpAuth }, async (request, reply) => {
    try {
      const host = hostRegistry.patch(request.params.hostId, request.body);
      return { host };
    } catch (error) {
      reply.code(400);
      return { ok: false, error: safeApiError(error, env.repoRoot) };
    }
  });

  function handleHostSave(hostId: string, body: HostMutationInput, reply: { code(statusCode: number): unknown }) {
    try {
      if (hostId !== body.id) {
        reply.code(400);
        return { ok: false, error: "Host id in path must match request body" };
      }
      const host = hostRegistry.upsert(body);
      return { host };
    } catch (error) {
      reply.code(400);
      return { ok: false, error: safeApiError(error, env.repoRoot) };
    }
  }

  app.delete<{ Params: { hostId: string } }>("/api/hosts/:hostId", { preHandler: auth.requireHttpAuth }, async (request, reply) => {
    try {
      if (sessionManager.hasActiveSessionsForHost(request.params.hostId)) {
        reply.code(409);
        return { ok: false, error: "Host has active sessions. Disable the host or terminate/clean its sessions before deleting it." };
      }
      const host = hostRegistry.delete(request.params.hostId);
      return { host };
    } catch (error) {
      reply.code(400);
      return { ok: false, error: safeApiError(error, env.repoRoot) };
    }
  });
  app.get("/api/ssh-keys", { preHandler: auth.requireHttpAuth }, async () => ({ keys: sshKeyRegistry.list() }));
  app.post<{
    Body: { id?: string; label?: string; privateKey?: string; filename?: string; comment?: string };
  }>("/api/ssh-keys/import", { preHandler: auth.requireHttpAuth }, async (request, reply) => {
    try {
      const label = typeof request.body?.label === "string" ? request.body.label : "";
      const privateKey = typeof request.body?.privateKey === "string" ? request.body.privateKey : "";
      const buffer = Buffer.from(privateKey, "utf8");
      assertPrivateKeyBuffer(buffer);
      const key = sshKeyRegistry.importManagedKey({
        ...(typeof request.body?.id === "string" ? { id: request.body.id } : {}),
        label,
        privateKey: buffer,
        ...(typeof request.body?.filename === "string" ? { originalFilename: request.body.filename } : {}),
        ...(typeof request.body?.comment === "string" ? { comment: request.body.comment } : {})
      });
      return { key };
    } catch (error) {
      reply.code(400);
      return { ok: false, error: safeApiError(error, env.repoRoot) };
    }
  });
  app.delete<{ Params: { keyId: string } }>("/api/ssh-keys/:keyId", { preHandler: auth.requireHttpAuth }, async (request, reply) => {
    try {
      if (hostRegistry.isKeyReferencedByEnabledHost(request.params.keyId)) {
        reply.code(409);
        return { ok: false, error: "SSH key is referenced by an enabled saved host. Disable or delete that host first." };
      }
      const key = sshKeyRegistry.delete(request.params.keyId);
      return { key };
    } catch (error) {
      reply.code(400);
      return { ok: false, error: safeApiError(error, env.repoRoot) };
    }
  });
  app.get("/api/sessions", { preHandler: auth.requireHttpAuth }, async () => ({ sessions: sessionManager.list() }));
  app.get("/api/resume-memory", { preHandler: auth.requireHttpAuth }, async () => ({ memory: sessionManager.listResumeMemory() }));
  app.post<{
    Body: {
      hostId?: string;
      cwd?: string;
      sessionName?: string;
      sessionId?: string;
      pastedResumeCommand?: string;
      note?: string;
      overwrite?: boolean;
    };
  }>("/api/resume-memory/import", { preHandler: auth.requireHttpAuth }, async (request, reply) => {
    try {
      const memory = sessionManager.importExternalResumeMemory({
        hostId: requiredBodyString(request.body?.hostId, "hostId"),
        cwd: requiredBodyString(request.body?.cwd, "cwd"),
        sessionName: requiredBodyString(request.body?.sessionName, "sessionName"),
        ...(typeof request.body?.sessionId === "string" ? { sessionId: request.body.sessionId } : {}),
        ...(typeof request.body?.pastedResumeCommand === "string" ? { pastedResumeCommand: request.body.pastedResumeCommand } : {}),
        ...(typeof request.body?.note === "string" ? { note: request.body.note } : {}),
        overwrite: request.body?.overwrite === true,
        actor: "local-owner",
        source: "manual-ui"
      });
      return { memory };
    } catch (error) {
      auditLog.write({
        type: "session.resume.import_failed",
        actor: "local-owner",
        result: "failure",
        metadata: {
          hostId: typeof request.body?.hostId === "string" ? request.body.hostId : undefined,
          cwd: typeof request.body?.cwd === "string" ? request.body.cwd : undefined,
          sessionName: typeof request.body?.sessionName === "string" ? request.body.sessionName : undefined,
          reason: safeApiError(error, env.repoRoot)
        }
      });
      reply.code(400);
      return { ok: false, error: safeApiError(error, env.repoRoot) };
    }
  });
  app.delete<{ Params: { resumeMemoryId: string } }>("/api/resume-memory/:resumeMemoryId", { preHandler: auth.requireHttpAuth }, async (request, reply) => {
    return handleForgetResumeMemoryId(request.params.resumeMemoryId, reply);
  });
  app.post<{ Params: { resumeMemoryId: string } }>("/api/resume-memory/:resumeMemoryId/forget", { preHandler: auth.requireHttpAuth }, async (request, reply) => {
    return handleForgetResumeMemoryId(request.params.resumeMemoryId, reply);
  });
  app.post("/api/sessions/save-close-active", { preHandler: auth.requireHttpAuth }, async () => {
    const result = sessionManager.requestSaveAndCloseActive("local-owner");
    return { ok: true, ...result };
  });
  app.get<{
    Params: { hostId: string };
    Querystring: { cwd?: string };
  }>("/api/hosts/:hostId/test", { preHandler: auth.requireHttpAuth }, async (request, reply) => {
    return handleHostTest(request.params.hostId, request.query.cwd, reply);
  });
  app.post<{
    Params: { hostId: string };
    Body: { cwd?: string };
  }>("/api/hosts/:hostId/test", { preHandler: auth.requireHttpAuth }, async (request, reply) => {
    const cwd = typeof request.body?.cwd === "string" ? request.body.cwd : undefined;
    return handleHostTest(request.params.hostId, cwd, reply);
  });

  async function handleHostTest(hostId: string, cwd: string | undefined, reply: { code(statusCode: number): unknown }) {
    try {
      const result = await runHostDiagnostics({
        hostRegistry,
        hostId,
        cwd,
        sshBatchMode: env.sshBatchMode,
        localPathExtra: env.CODEX_MUX_LOCAL_PATH_EXTRA
      });
      auditLog.write({
        type: "host.tested",
        actor: "local-owner",
        hostId: result.hostId,
        cwd: result.cwd,
        adapter: result.adapter,
        result: result.ok ? "success" : "failure",
        metadata: { checks: result.checks.map((check) => ({ name: check.name, status: check.status, category: check.category })) }
      });
      return result;
    } catch (error) {
      auditLog.write({
        type: "host.tested",
        actor: "local-owner",
        hostId,
        result: "failure",
        ...(cwd === undefined ? {} : { cwd }),
        metadata: { reason: safeApiError(error, env.repoRoot) }
      });
      reply.code(400);
      return {
        hostId,
        adapter: "ssh-tmux-codex" as const,
        cwd: cwd ?? "",
        ok: false,
        checks: [{
          name: "host-config" as const,
          ok: false,
          status: "fail" as const,
          category: "unknown" as const,
          message: safeApiError(error, env.repoRoot),
          remediation: "Confirm the host ID is saved, enabled, and configured with an allowlisted remote cwd."
        }]
      };
    }
  }

  function handleForgetResumeMemoryId(resumeMemoryId: string, reply: { code(statusCode: number): unknown }) {
    try {
      const existing = sessionManager.listResumeMemory().find((memory) => memory.id === resumeMemoryId);
      if (!existing) {
        reply.code(404);
        return { ok: false, error: "Resume memory not found" };
      }
      const memory = sessionManager.forgetResumeMemory({
        hostId: existing.hostId,
        cwd: existing.cwd,
        sessionName: existing.sessionName,
        actor: "local-owner"
      });
      return { memory };
    } catch (error) {
      reply.code(400);
      return { ok: false, error: safeApiError(error, env.repoRoot) };
    }
  }

  app.addHook("onClose", async () => {
    auditLog.write({
      type: "server.shutdown.started",
      actor: "system",
      result: "success",
      metadata: { activeSessions: sessionManager.list().length }
    });
    await closeWebSocketsGracefully(wss);
    sessionManager.close();
    await new Promise<void>((resolve, reject) => {
      wss.close((error) => {
        if (error) reject(error);
        else resolve();
      });
    });
    auditLog.write({
      type: "server.shutdown.completed",
      actor: "system",
      result: "success",
      metadata: { activeSessions: sessionManager.list().length }
    });
    sessionStore.close();
  });

  const webDist = path.resolve(env.repoRoot, "apps/web/dist");
  const webIndex = path.join(webDist, "index.html");
  if (env.NODE_ENV === "production" && !fs.existsSync(webIndex)) {
    throw new Error(
      `Production frontend build not found at ${webIndex}. ` +
      "Run npm run build before npm run start:prod."
    );
  }

  if (fs.existsSync(webDist)) {
    await app.register(fastifyStatic, { root: webDist, prefix: "/" });
    app.setNotFoundHandler((_request, reply) => {
      reply.sendFile("index.html");
    });
  }

  app.server.on("upgrade", (request, socket, head) => {
    const pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    if (pathname !== "/ws/terminal") return;
    if (!authorizeUpgrade({
      auth,
      sessionManager,
        publicOrigin: env.CODEX_MUX_PUBLIC_ORIGIN,
        maxInputBytes: env.CODEX_MUX_MAX_INPUT_BYTES,
        maxPromptPasteBytes: env.CODEX_MUX_MAX_PROMPT_PASTE_BYTES
      }, request)) {
      auditLog.write({
        type: "auth.failed",
        actor: "unknown",
        result: "failure",
        metadata: {
          transport: "websocket",
          path: pathname,
          remoteAddress: request.socket.remoteAddress
        }
      });
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(request, socket, head, (ws) => {
      wss.emit("connection", ws, request);
    });
  });

  return app;
}

async function closeWebSocketsGracefully(wss: { clients: Set<{ readyState: number; close(code?: number, reason?: Buffer): void; terminate(): void }> }): Promise<void> {
  for (const client of wss.clients) {
    if (client.readyState === 1) client.close(1001, Buffer.from("Server shutting down"));
  }
  await new Promise((resolve) => setTimeout(resolve, 500));
  for (const client of wss.clients) {
    if (client.readyState === 1 || client.readyState === 2) client.terminate();
  }
}

function safeApiError(error: unknown, repoRoot: string): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw
    .replaceAll(repoRoot, "<repo>")
    .replace(/\.local\/ssh-keys\/[A-Za-z0-9_.-]+\.key/g, ".local/ssh-keys/<key>.key")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 500) || "Request failed";
}

function requiredBodyString(value: unknown, name: string): string {
  if (typeof value !== "string" || value.trim().length === 0) throw new Error(`${name} is required`);
  return value;
}
