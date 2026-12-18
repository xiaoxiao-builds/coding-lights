import { DEFAULT_PORT, DEFAULT_HOST } from "@coding-lights/shared";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadLocalConnectors } from "./adapters/connector.js";
import { buildDaemonApp } from "./app.js";

process.umask(0o077);

const port = parseInt(process.env.CODING_LIGHT_DAEMON_PORT || process.env.CODING_LIGHT_PORT || String(DEFAULT_PORT), 10);
const host = DEFAULT_HOST;

const KNOWN_STARTUP_ERRNO_CODES = new Set([
  "EACCES",
  "EADDRINUSE",
  "EADDRNOTAVAIL",
  "EEXIST",
  "EINVAL",
  "EISDIR",
  "EMFILE",
  "ENFILE",
  "ENOENT",
  "ENOTDIR",
  "EPERM",
]);

function sanitizedStartupErrorCode(error: unknown): string {
  try {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (typeof code === "string" && KNOWN_STARTUP_ERRNO_CODES.has(code)) return code;
  } catch {
    // Ignore hostile or non-standard error getters.
  }
  if (error instanceof SyntaxError) return "SYNTAX_ERROR";
  if (error instanceof TypeError) return "TYPE_ERROR";
  if (error instanceof RangeError) return "RANGE_ERROR";
  return "STARTUP_ERROR";
}

async function main() {
  let fastify: Awaited<ReturnType<typeof buildDaemonApp>> | undefined;

  const managed = process.argv.includes("--parent-eof");
  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    setTimeout(() => process.exit(1), 3000).unref();
    if (fastify) {
      for (const client of fastify.websocketServer.clients) client.terminate();
      await fastify.close();
    }
    process.exit(0);
  };
  const stop = () => { void shutdown().catch(() => process.exit(1)); };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  if (managed) {
    process.stdout.on("error", stop);
    process.stdin.once("end", stop).once("error", stop).resume();
  }
  try {
    loadLocalConnectors(process.env.CODING_LIGHT_APP_SUPPORT_DIR);
    fastify = await buildDaemonApp({
      logger: false,
      disableRequestLogging: true,
      allowDevelopmentOrigins: process.argv.includes("--allow-development-origins")
        || process.env.CODING_LIGHT_ALLOW_DEV_ORIGINS === "1",
    });

    await fastify.listen({ port, host });
    if (managed) process.stdout.write("listening\n");
  } catch (error) {
    const code = sanitizedStartupErrorCode(error);
    if (managed && code === "EADDRINUSE") process.exit(98);
    process.stderr.write(`[Coding Lights daemon] Startup failed (${code})\n`);
    process.exit(1);
  }
}

function isMainModule(): boolean {
  return Boolean(process.argv[1])
    && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
}

if (isMainModule()) {
  main();
}
