import path from "node:path";
import fs from "node:fs";
import Fastify from "fastify";
import cors from "@fastify/cors";
import fastifyStatic from "@fastify/static";
import type { AppEnv } from "./config/env.js";
import { HostRegistry } from "./config/hostRegistry.js";
import { OwnerTokenAuth } from "./auth/ownerToken.js";
import { AuditLog } from "./db/auditLog.js";
import { SessionStore } from "./db/sessionStore.js";
import { runHostDiagnostics } from "./diagnostics/hostDiagnostics.js";
import { SessionManager } from "./sessions/SessionManager.js";
import { authorizeUpgrade, createTerminalSocketServer, isAllowedBrowserOrigin } from "./ws/terminalSocket.js";

export async function buildApp(env: AppEnv) {
  const app = Fastify({ logger: true });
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
  const hostRegistry = HostRegistry.loadWithOptions(env.CODEX_MUX_HOSTS_FILE, env.repoRoot, {
    enableAppServer: env.enableAppServer
  });
  const sessionManager = new SessionManager({
    hostRegistry,
    auditLog,
    sessionStore,
    sshBatchMode: env.sshBatchMode,
    maxSessions: env.CODEX_MUX_MAX_SESSIONS,
    maxSessionsPerHost: env.CODEX_MUX_MAX_SESSIONS_PER_HOST,
    idleTimeoutMs: env.CODEX_MUX_IDLE_TIMEOUT_MS
  });
  const wss = createTerminalSocketServer({
    auth,
    sessionManager,
    publicOrigin: env.CODEX_MUX_PUBLIC_ORIGIN,
    maxInputBytes: env.CODEX_MUX_MAX_INPUT_BYTES,
    logger: app.log
  });

  await app.register(cors, {
    origin: (origin, callback) => {
      callback(null, isAllowedBrowserOrigin(origin, env.CODEX_MUX_PUBLIC_ORIGIN));
    },
    credentials: false
  });

  app.get("/healthz", async () => ({ ok: true, time: new Date().toISOString() }));
  app.get("/api/hosts", { preHandler: auth.requireHttpAuth }, async () => ({ hosts: hostRegistry.list() }));
  app.get("/api/sessions", { preHandler: auth.requireHttpAuth }, async () => ({ sessions: sessionManager.list() }));
  app.get<{
    Params: { hostId: string };
    Querystring: { cwd?: string };
  }>("/api/hosts/:hostId/test", { preHandler: auth.requireHttpAuth }, async (request, reply) => {
    try {
      const result = await runHostDiagnostics({
        hostRegistry,
        hostId: request.params.hostId,
        cwd: request.query.cwd,
        sshBatchMode: env.sshBatchMode
      });
      auditLog.write({
        type: "host.tested",
        actor: "local-owner",
        hostId: result.hostId,
        cwd: result.cwd,
        adapter: result.adapter,
        result: result.ok ? "success" : "failure",
        metadata: { checks: result.checks.map((check) => ({ name: check.name, ok: check.ok })) }
      });
      return result;
    } catch (error) {
      auditLog.write({
        type: "host.tested",
        actor: "local-owner",
        hostId: request.params.hostId,
        result: "failure",
        ...(request.query.cwd === undefined ? {} : { cwd: request.query.cwd }),
        metadata: { reason: error instanceof Error ? error.message : String(error) }
      });
      reply.code(400);
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error)
      };
    }
  });

  app.addHook("onClose", async () => {
    sessionManager.close();
    for (const client of wss.clients) client.terminate();
    await new Promise<void>((resolve, reject) => {
      wss.close((error) => {
        if (error) reject(error);
        else resolve();
      });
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
      maxInputBytes: env.CODEX_MUX_MAX_INPUT_BYTES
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
