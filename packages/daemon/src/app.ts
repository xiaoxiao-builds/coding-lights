import Fastify, { type FastifyBaseLogger, type FastifyInstance } from "fastify";
import fastifyCors from "@fastify/cors";
import fastifyWebsocket from "@fastify/websocket";
import { createDaemonRuntime, type DaemonRuntime } from "./runtime.js";
import { registerRoutes } from "./routes.js";
import {
  bearerToken,
  hasWebsocketBaseProtocol,
  isLoopbackHost,
  isTrustedOrigin,
  loadOrCreateAccessToken,
  tokenMatches,
  websocketToken,
} from "./security.js";

export interface DaemonAppOptions {
  runtime?: DaemonRuntime;
  logger?: boolean | FastifyBaseLogger;
  disableRequestLogging?: boolean;
  accessToken?: string;
  accessTokenFile?: string;
  allowDevelopmentOrigins?: boolean;
  timeDerivedSnapshotIntervalMs?: number;
}

const DAEMON_BODY_LIMIT_BYTES = 64 * 1024;
export const WEBSOCKET_MAX_PAYLOAD_BYTES = 16 * 1024;

function isWebSocketUpgrade(upgrade: string | undefined): boolean {
  return upgrade?.toLowerCase() === "websocket";
}

export async function buildDaemonApp(options: DaemonAppOptions = {}): Promise<FastifyInstance> {
  const fastify = Fastify({
    logger: options.logger ?? false,
    disableRequestLogging: options.disableRequestLogging ?? false,
    bodyLimit: DAEMON_BODY_LIMIT_BYTES,
  });
  const accessToken = loadOrCreateAccessToken(options);
  const allowDevelopmentOrigins = options.allowDevelopmentOrigins ?? false;

  fastify.addHook("onRequest", async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    if (isWebSocketUpgrade(request.headers.upgrade)) return;

    if (!isLoopbackHost(request.headers.host)) {
      reply.header("Connection", "close");
      return reply.code(403).send({ ok: false, error: "Forbidden host" });
    }

    const origin = request.headers.origin;
    if (origin && !isTrustedOrigin(origin, allowDevelopmentOrigins)) {
      reply.header("Connection", "close");
      return reply.code(403).send({ ok: false, error: "Forbidden origin" });
    }
  });

  await fastify.register(fastifyCors, {
    origin(origin, callback) {
      callback(null, origin ? isTrustedOrigin(origin, allowDevelopmentOrigins) : false);
    },
    methods: ["GET", "POST", "OPTIONS"],
    allowedHeaders: ["Authorization", "Content-Type"],
    credentials: false,
    strictPreflight: true,
  });

  fastify.addHook("preValidation", async (request, reply) => {
    const isUpgrade = isWebSocketUpgrade(request.headers.upgrade);
    if (isUpgrade && !isLoopbackHost(request.headers.host)) {
      return reply.code(403).send({ ok: false, error: "Forbidden host" });
    }
    if (isUpgrade && request.headers.origin && !isTrustedOrigin(request.headers.origin, allowDevelopmentOrigins)) {
      return reply.code(403).send({ ok: false, error: "Forbidden origin" });
    }
    if (isUpgrade && !hasWebsocketBaseProtocol(request.headers["sec-websocket-protocol"])) {
      return reply.code(400).send({ ok: false, error: "WebSocket protocol required" });
    }
    const candidate = isUpgrade
      ? websocketToken(request.headers["sec-websocket-protocol"])
      : bearerToken(request.headers.authorization);

    if (!tokenMatches(candidate, accessToken)) {
      reply.header("Connection", "close");
      if (!isUpgrade) reply.header("WWW-Authenticate", 'Bearer realm="coding-lights"');
      return reply.code(401).send({ ok: false, error: "Unauthorized" });
    }
  });

  await fastify.register(fastifyWebsocket, {
    options: {
      maxPayload: WEBSOCKET_MAX_PAYLOAD_BYTES,
      handleProtocols(protocols) {
        return protocols.has("coding-lights") ? "coding-lights" : false;
      },
    },
  });
  const ownsRuntime = options.runtime === undefined;
  const runtime = options.runtime ?? createDaemonRuntime();
  if (ownsRuntime) {
    fastify.addHook("onClose", async () => runtime.close());
  }
  try {
    await registerRoutes(fastify, runtime, {
      timeDerivedSnapshotIntervalMs: options.timeDerivedSnapshotIntervalMs,
    });
  } catch (error) {
    if (ownsRuntime) runtime.close();
    throw error;
  }

  return fastify;
}
