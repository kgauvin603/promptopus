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
import { SessionManager } from "./sessions/SessionManager.js";
import { authorizeUpgrade, createTerminalSocketServer, isAllowedBrowserOrigin } from "./ws/terminalSocket.js";

export async function buildApp(env: AppEnv) {
  const app = Fastify({ logger: true });
  const auth = new OwnerTokenAuth(env.CODEX_MUX_OWNER_TOKEN);
  const hostRegistry = HostRegistry.loadWithOptions(env.CODEX_MUX_HOSTS_FILE, env.repoRoot, {
    enableAppServer: env.enableAppServer
  });
  const sessionStore = new SessionStore(env.CODEX_MUX_DB_FILE, env.repoRoot);
  const auditLog = new AuditLog(env.CODEX_MUX_AUDIT_LOG, env.repoRoot, sessionStore);
  const sessionManager = new SessionManager({
    hostRegistry,
    auditLog,
    sessionStore,
    sshBatchMode: env.sshBatchMode,
    maxSessions: env.CODEX_MUX_MAX_SESSIONS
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
