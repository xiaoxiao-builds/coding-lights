import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  createDaemonAccessTokenCache,
  daemonAccessTokenPath,
  daemonAuthorizationHeaders,
  normalizeDaemonRequestUrl,
  requestDaemonJson,
  resolveDaemonAccessToken,
} from "./daemon-access.js";

const VALID_TOKEN = "A".repeat(43);
const ROTATED_TOKEN = "B".repeat(43);

test("prefers the explicit daemon access token over token files", () => {
  const token = resolveDaemonAccessToken({
    env: {
      CODING_LIGHT_ACCESS_TOKEN: VALID_TOKEN,
      CODING_LIGHT_ACCESS_TOKEN_FILE: "/must/not/be/read",
    },
    onTokenRead: () => {
      throw new Error("token file should not be read");
    },
  });

  assert.equal(token, VALID_TOKEN);
  assert.deepEqual(daemonAuthorizationHeaders({ env: { CODING_LIGHT_ACCESS_TOKEN: VALID_TOKEN } }), {
    Authorization: `Bearer ${VALID_TOKEN}`,
  });
});

test("reads the daemon access token after removing one trailing CRLF", () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "coding-lights-codex-token-"));
  const tokenPath = path.join(tempRoot, "daemon-access-token");
  fs.writeFileSync(tokenPath, `${VALID_TOKEN}\r\n`, { mode: 0o600 });

  assert.equal(resolveDaemonAccessToken({
    env: { CODING_LIGHT_ACCESS_TOKEN_FILE: tokenPath },
  }), VALID_TOKEN);
});

test("keeps the daemon token only in memory until the safe file identity changes", () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "coding-lights-codex-token-cache-"));
  const tokenPath = path.join(tempRoot, "daemon-access-token");
  fs.writeFileSync(tokenPath, `${VALID_TOKEN}\n`, { mode: 0o600 });
  const cache = createDaemonAccessTokenCache();
  let reads = 0;
  const options = {
    env: { CODING_LIGHT_ACCESS_TOKEN_FILE: tokenPath },
    onTokenRead: () => {
      reads += 1;
    },
  };

  assert.equal(cache.get(options), VALID_TOKEN);
  assert.equal(cache.get(options), VALID_TOKEN);
  assert.equal(reads, 1);

  const replacement = path.join(tempRoot, "daemon-access-token.next");
  fs.writeFileSync(replacement, `${ROTATED_TOKEN}\n`, { mode: 0o600 });
  fs.renameSync(replacement, tokenPath);
  assert.equal(cache.get(options), ROTATED_TOKEN);
  assert.equal(reads, 2);
});

test("reads daemon token files through a bounded stable descriptor and does not cache failures", {
  skip: process.platform === "win32",
}, (t) => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "coding-lights-codex-token-safety-"));
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
  const tokenPath = path.join(tempRoot, "daemon-access-token");
  const symlinkPath = path.join(tempRoot, "daemon-access-token.symlink");
  const hardlinkPath = path.join(tempRoot, "daemon-access-token.hardlink");
  const oversizedPath = path.join(tempRoot, "daemon-access-token.oversized");
  const replacementPath = path.join(tempRoot, "daemon-access-token.next");
  fs.writeFileSync(tokenPath, `${VALID_TOKEN}\n`, { mode: 0o600 });
  fs.symlinkSync(tokenPath, symlinkPath);
  fs.linkSync(tokenPath, hardlinkPath);
  fs.writeFileSync(oversizedPath, "C".repeat(131), { mode: 0o600 });
  fs.writeFileSync(replacementPath, `${ROTATED_TOKEN}\n`, { mode: 0o600 });

  for (const unsafePath of [symlinkPath, hardlinkPath, oversizedPath]) {
    assert.throws(
      () => resolveDaemonAccessToken({
        env: { CODING_LIGHT_ACCESS_TOKEN_FILE: unsafePath },
      }),
      /access token is unavailable/,
    );
  }

  fs.unlinkSync(hardlinkPath);
  const cache = createDaemonAccessTokenCache();
  let maximumBytesRead = 0;
  let replacePath = true;
  assert.throws(
    () => cache.get({
      env: { CODING_LIGHT_ACCESS_TOKEN_FILE: tokenPath },
      onTokenRead: (bytesRead) => {
        maximumBytesRead = Math.max(maximumBytesRead, bytesRead);
      },
      afterTokenRead: () => {
        if (!replacePath) return;
        replacePath = false;
        fs.renameSync(replacementPath, tokenPath);
      },
    }),
    /access token is unavailable/,
  );
  assert.ok(maximumBytesRead <= 131);
  assert.equal(cache.get({
    env: { CODING_LIGHT_ACCESS_TOKEN_FILE: tokenPath },
    onTokenRead: (bytesRead) => {
      maximumBytesRead = Math.max(maximumBytesRead, bytesRead);
    },
  }), ROTATED_TOKEN);
  assert.ok(maximumBytesRead <= 131);
});

test("derives platform-specific default daemon token paths", () => {
  assert.equal(
    daemonAccessTokenPath({ env: {}, platform: "darwin", homeDir: "/Users/fixture" }),
    "/Users/fixture/Library/Application Support/CodingLightsSource/daemon-access-token",
  );
  assert.equal(
    daemonAccessTokenPath({
      env: { LOCALAPPDATA: "C:\\Users\\fixture\\AppData\\Local" },
      platform: "win32",
      homeDir: "C:\\Users\\fixture",
    }),
    "C:\\Users\\fixture\\AppData\\Local\\CodingLightsSource\\daemon-access-token",
  );
  assert.equal(
    daemonAccessTokenPath({
      env: { APPDATA: "C:\\Users\\fixture\\AppData\\Roaming" },
      platform: "win32",
      homeDir: "C:\\Users\\fixture",
    }),
    "C:\\Users\\fixture\\AppData\\Roaming\\CodingLightsSource\\daemon-access-token",
  );
  assert.equal(
    daemonAccessTokenPath({ env: {}, platform: "linux", homeDir: "/home/fixture" }),
    "/home/fixture/.coding-lights-source/daemon-access-token",
  );
});

test("fails closed for missing or invalid daemon access tokens", (t) => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "coding-lights-codex-token-invalid-"));
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
  const invalidWhitespacePath = path.join(tempRoot, "invalid-whitespace");
  const invalidNewlinePath = path.join(tempRoot, "invalid-newline");
  fs.writeFileSync(invalidWhitespacePath, `${VALID_TOKEN} \n`, { mode: 0o600 });
  fs.writeFileSync(invalidNewlinePath, `${VALID_TOKEN}\n\n`, { mode: 0o600 });

  assert.throws(
    () => resolveDaemonAccessToken({
      env: { CODING_LIGHT_ACCESS_TOKEN_FILE: "/missing/token" },
    }),
    /access token is unavailable/,
  );
  assert.throws(
    () => resolveDaemonAccessToken({
      env: { CODING_LIGHT_ACCESS_TOKEN_FILE: invalidWhitespacePath },
    }),
    /access token file is invalid/i,
  );
  assert.throws(
    () => resolveDaemonAccessToken({
      env: { CODING_LIGHT_ACCESS_TOKEN_FILE: invalidNewlinePath },
    }),
    /access token file is invalid/i,
  );
});

test("rejects a non-empty invalid env token without falling back to a valid file", () => {
  let tokenFileRead = false;
  assert.throws(
    () => resolveDaemonAccessToken({
      env: {
        CODING_LIGHT_ACCESS_TOKEN: ` ${VALID_TOKEN} `,
        CODING_LIGHT_ACCESS_TOKEN_FILE: "/valid/token",
      },
      onTokenRead: () => {
        tokenFileRead = true;
      },
    }),
    /CODING_LIGHT_ACCESS_TOKEN is invalid/,
  );
  assert.equal(tokenFileRead, false);
});

test("accepts only exact loopback daemon event and projects URLs", () => {
  assert.equal(normalizeDaemonRequestUrl("http://127.0.0.1:8765/event").href, "http://127.0.0.1:8765/event");
  assert.equal(normalizeDaemonRequestUrl("http://localhost:65535/projects").href, "http://localhost:65535/projects");

  for (const value of [
    "https://127.0.0.1:8765/event",
    "http://192.168.1.10:8765/event",
    "http://example.com:8765/event",
    "http://user@127.0.0.1:8765/event",
    "http://127.0.0.1:8765/event?next=remote",
    "http://127.0.0.1:8765/event#fragment",
    "http://127.0.0.1:8765/events",
    "http://127.0.0.1:0/event",
    "http://127.0.0.1:65536/event",
    "http://127.0.0.1:08765/event",
  ]) {
    assert.throws(() => normalizeDaemonRequestUrl(value), /exact loopback/);
  }
});

test("rejects a non-loopback URL before reading the daemon token", async () => {
  let tokenFileRead = false;
  await assert.rejects(
    requestDaemonJson("http://example.com:8765/event", {
      env: { CODING_LIGHT_ACCESS_TOKEN_FILE: "/valid/token" },
      onTokenRead: () => {
        tokenFileRead = true;
      },
    }),
    /exact loopback/,
  );
  assert.equal(tokenFileRead, false);
});

test("uses a direct daemon connection and does not follow redirects", async () => {
  let proxyHits = 0;
  let redirectTargetHits = 0;
  const proxy = http.createServer((_request, response) => {
    proxyHits += 1;
    response.writeHead(502, { "Content-Type": "application/json" });
    response.end('{"ok":false}');
  });
  const redirectTarget = http.createServer((_request, response) => {
    redirectTargetHits += 1;
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end('{"ok":true}');
  });
  const redirectTargetPort = await listenOnLoopback(redirectTarget);
  const redirectSource = http.createServer((_request, response) => {
    response.writeHead(302, {
      "Content-Type": "application/json",
      Location: `http://127.0.0.1:${redirectTargetPort}/event`,
    });
    response.end('{"ok":false}');
  });
  const proxyPort = await listenOnLoopback(proxy);
  const redirectSourcePort = await listenOnLoopback(redirectSource);

  try {
    const response = await requestDaemonJson<{ ok: boolean }>(
      `http://127.0.0.1:${redirectSourcePort}/event`,
      {
        env: {
          CODING_LIGHT_ACCESS_TOKEN: VALID_TOKEN,
          HTTP_PROXY: `http://127.0.0.1:${proxyPort}`,
          HTTPS_PROXY: `http://127.0.0.1:${proxyPort}`,
        },
      },
    );
    assert.equal(response.status, 302);
    assert.equal(response.ok, false);
    assert.deepEqual(response.data, { ok: false });
    assert.equal(proxyHits, 0);
    assert.equal(redirectTargetHits, 0);
  } finally {
    await Promise.all([closeServer(proxy), closeServer(redirectSource), closeServer(redirectTarget)]);
  }
});

test("invalidates the in-memory token and retries once after daemon 401", async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "coding-lights-codex-token-rotation-"));
  const tokenPath = path.join(tempRoot, "daemon-access-token");
  fs.writeFileSync(tokenPath, `${VALID_TOKEN}\n`, { mode: 0o600 });
  const authorizations: string[] = [];
  let requests = 0;
  const server = http.createServer((request, response) => {
    requests += 1;
    authorizations.push(String(request.headers.authorization || ""));
    if (requests === 1) {
      const replacement = path.join(tempRoot, "daemon-access-token.next");
      fs.writeFileSync(replacement, `${ROTATED_TOKEN}\n`, { mode: 0o600 });
      fs.renameSync(replacement, tokenPath);
      response.writeHead(401, { "Content-Type": "application/json" });
      response.end('{"ok":false}');
      return;
    }
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end('{"ok":true}');
  });
  const port = await listenOnLoopback(server);

  try {
    const response = await requestDaemonJson<{ ok: boolean }>(
      `http://127.0.0.1:${port}/event`,
      {
        env: { CODING_LIGHT_ACCESS_TOKEN_FILE: tokenPath },
        tokenCache: createDaemonAccessTokenCache(),
      },
    );
    assert.equal(response.status, 200);
    assert.deepEqual(authorizations, [
      `Bearer ${VALID_TOKEN}`,
      `Bearer ${ROTATED_TOKEN}`,
    ]);
  } finally {
    await closeServer(server);
  }
});

test("long-running daemon access has no token cache persistence path", () => {
  const source = [
    fileURLToPath(new URL("../src/daemon-access.ts", import.meta.url)),
    fileURLToPath(import.meta.resolve("@coding-lights/platform/daemon-loopback")),
  ].map(file => fs.readFileSync(file, "utf8")).join("\n");
  assert.doesNotMatch(source, /fs\.(?:writeFile|appendFile|truncate|createWriteStream)/u);
  assert.doesNotMatch(source, /\b(?:localStorage|indexedDB|DatabaseSync|node:sqlite)\b/iu);
});

test("Codex accepts a 1 MiB chunked snapshot and rejects one extra byte or invalid JSON", async () => {
  let payload = '"' + "q".repeat(1024 * 1024 - 2) + '"';
  const server = http.createServer((_request, response) => {
    response.write(payload.slice(0, 3000));
    response.end(payload.slice(3000));
  });
  const port = await listenOnLoopback(server);
  const read = () => requestDaemonJson<string>(`http://127.0.0.1:${port}/projects`, {
    env: { CODING_LIGHT_ACCESS_TOKEN: VALID_TOKEN },
  });
  try {
    assert.equal((await read()).data.length, payload.length - 2);
    payload += " ";
    await assert.rejects(read(), /too large/);
    payload = "{";
    await assert.rejects(read(), /invalid JSON/);
  } finally {
    await closeServer(server);
  }
});

test("enforces a wall-clock deadline even when the daemon trickles bytes", async () => {
  const slowTrickle = http.createServer((_request, response) => {
    response.writeHead(200, { "Content-Type": "application/json" });
    response.write('{"payload":"');
    const interval = setInterval(() => response.write("x"), 10);
    response.once("close", () => clearInterval(interval));
  });
  const slowTricklePort = await listenOnLoopback(slowTrickle);
  const startedAt = Date.now();

  try {
    await assert.rejects(
      requestDaemonJson(`http://127.0.0.1:${slowTricklePort}/event`, {
        env: { CODING_LIGHT_ACCESS_TOKEN: VALID_TOKEN },
        timeoutMs: 75,
      }),
      /timed out/,
    );
    assert.ok(Date.now() - startedAt < 1_000, "slow response must not extend the wall-clock deadline");
  } finally {
    await closeServer(slowTrickle);
  }
});

function listenOnLoopback(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("test server did not expose a TCP port"));
        return;
      }
      resolve(address.port);
    });
  });
}

function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
}
