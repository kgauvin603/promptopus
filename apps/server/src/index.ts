import { loadEnv } from "./config/env.js";
import { buildApp } from "./app.js";

const env = loadEnv();
const app = await buildApp(env);

await app.listen({ host: env.CODEX_MUX_HOST, port: env.CODEX_MUX_PORT });
app.log.info(`codex-mux server listening on http://${env.CODEX_MUX_HOST}:${env.CODEX_MUX_PORT}`);
