import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  createDaemonAccessTokenCache, daemonProjectsUrl, normalizeDaemonEventUrl, resolveDaemonAccessToken,
} from "../src/shared/daemon-loopback.mjs";

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
}

function close(server) {
  return new Promise((resolve) => server.close(resolve));
}

function port(server) {
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("fixture server did not bind a TCP port");
  return address.port;
}

export async function verifyDirectLoopbackTransport(fetchImpl) {
  const directRequests = [];
  const proxyRequests = [];
  const redirectedRequests = [];
  const stalled = http.createServer(() => {});
  let slowTrickleWrites = 0;
  const slowTrickle = http.createServer((_request, response) => {
    response.writeHead(200, { "Content-Type": "application/json" });
    response.write('{"payload":"');
    const interval = setInterval(() => {
      slowTrickleWrites += 1;
      response.write("x");
    }, 10);
    response.once("close", () => clearInterval(interval));
  });
  const oversized = http.createServer((_request, response) => {
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify({ payload: "X".repeat(1024) }));
  });
  const jsonResponse = (records, status = 200, location = "") => http.createServer((request, response) => {
    records.push({ url: request.url, authorization: request.headers.authorization });
    response.statusCode = status;
    if (location) response.setHeader("Location", location);
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify({ ok: status >= 200 && status < 300 }));
  });

  const direct = jsonResponse(directRequests);
  const proxy = jsonResponse(proxyRequests);
  const destination = jsonResponse(redirectedRequests);
  await Promise.all([
    listen(direct),
    listen(proxy),
    listen(destination),
    listen(stalled),
    listen(slowTrickle),
    listen(oversized),
  ]);
  const redirect = jsonResponse([], 302, `http://127.0.0.1:${port(destination)}/capture`);
  await listen(redirect);

  const previous = {
    HTTP_PROXY: process.env.HTTP_PROXY,
    http_proxy: process.env.http_proxy,
    NO_PROXY: process.env.NO_PROXY,
    no_proxy: process.env.no_proxy,
  };
  try {
    const proxyUrl = `http://127.0.0.1:${port(proxy)}`;
    process.env.HTTP_PROXY = proxyUrl;
    process.env.http_proxy = proxyUrl;
    process.env.NO_PROXY = "";
    process.env.no_proxy = "";
    for (const origin of ["https://127.0.0.1", "http://example.invalid", "http://user@localhost"]) {
      await assert.rejects(fetchImpl(`${origin}:${port(direct)}/event`), /local daemon URL/);
    }
    const response = await fetchImpl(`http://127.0.0.1:${port(direct)}/event`, {
      method: "POST",
      headers: { Authorization: "Bearer fixture-token" },
      body: "{}",
    });
    assert.equal(response.status, 200);
    assert.equal(directRequests.length, 1);
    assert.equal(directRequests[0].authorization, "Bearer fixture-token");
    assert.equal(proxyRequests.length, 0);

    const redirected = await fetchImpl(`http://127.0.0.1:${port(redirect)}/event`, {
      method: "POST",
      headers: { Authorization: "Bearer fixture-token" },
      body: "{}",
    });
    assert.equal(redirected.status, 302);
    assert.equal(redirectedRequests.length, 0);

    await assert.rejects(
      fetchImpl(`http://127.0.0.1:${port(stalled)}/event`, { timeoutMs: 50 }),
      /timed out/,
    );
    await assert.rejects(
      fetchImpl(`http://127.0.0.1:${port(slowTrickle)}/event`, { timeoutMs: 75 }),
      /timed out/,
    );
    assert.ok(
      slowTrickleWrites < 32,
      "slow response data must not extend the request deadline",
    );
    await assert.rejects(
      fetchImpl(`http://127.0.0.1:${port(oversized)}/event`, { maxResponseBytes: 64 }),
      /too large/,
    );
    const controller = new AbortController();
    const abortTimer = setTimeout(() => controller.abort(), 20);
    try {
      await assert.rejects(
        fetchImpl(`http://127.0.0.1:${port(stalled)}/event`, {
          signal: controller.signal,
          timeoutMs: 1_000,
        }),
        /aborted/i,
      );
    } finally {
      clearTimeout(abortTimer);
    }
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await Promise.all([
      close(direct),
      close(proxy),
      close(destination),
      close(redirect),
      close(stalled),
      close(slowTrickle),
      close(oversized),
    ]);
  }
}

// Run the same boundary cases through each actual platform reporter.
export function verifyWatcherTransport(label, platform, report) {
  const initial = "A".repeat(43);
  function fixture(t, rotated = "R".repeat(43)) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "coding-lights-watcher-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const file = path.join(root, "daemon-access-token");
    const replacement = file + ".next";
    fs.writeFileSync(file, initial + "\n", { mode: 0o600 });
    fs.writeFileSync(replacement, rotated + "\n", { mode: 0o600 });
    return {
      file, rotated,
      replace: () => fs.renameSync(replacement, file),
      options: { platform, env: { CODING_LIGHT_ACCESS_TOKEN_FILE: file }, tokenCache: createDaemonAccessTokenCache() },
    };
  }

  test(label + " runner accepts only exact loopback daemon event URLs", async () => {
    const endpoint = "http://127.0.0.1:8765/event";
    assert.equal(normalizeDaemonEventUrl(endpoint), endpoint);
    assert.equal(normalizeDaemonEventUrl("http://localhost:18765/event"), "http://localhost:18765/event");
    assert.equal(daemonProjectsUrl(endpoint), "http://127.0.0.1:8765/projects");
    for (const daemonEventUrl of [
      "https://attacker.invalid/collect", "http://127.0.0.1:8765@attacker.invalid/event",
      endpoint + "?redirect=1", daemonProjectsUrl(endpoint), "http://127.0.0.1:0/event", "http://127.0.0.1:65536/event",
    ]) {
      assert.throws(() => normalizeDaemonEventUrl(daemonEventUrl), /loopback|port/u);
      await assert.rejects(report([{}], {
        daemonEventUrl, platform,
        tokenCache: { get: () => assert.fail("unexpected credential read") },
        fetchImpl: () => assert.fail("unexpected network access"),
      }), /loopback|port/u);
    }
  });

  test(label + " watcher caches tokens only while the file identity is unchanged", t => {
    const { options, replace, rotated } = fixture(t);
    let reads = 0;
    options.onTokenRead = () => reads++;
    assert.equal(options.tokenCache.get(options), initial);
    assert.equal(options.tokenCache.get(options), initial);
    assert.equal(reads, 1);
    replace();
    assert.equal(options.tokenCache.get(options), rotated);
    assert.equal(reads, 2);
  });

  test(label + " watcher rejects unsafe files and replacement without caching failure",
    { skip: platform === "darwin" && process.platform === "win32" }, t => {
      const { file, options, replace, rotated } = fixture(t, "R".repeat(platform === "win32" ? 44 : 43));
      const unsafe = [file + ".oversized", file + ".hardlink"];
      fs.writeFileSync(unsafe[0], "S".repeat(131), { mode: 0o600 });
      fs.linkSync(file, unsafe[1]);
      if (process.platform !== "win32") {
        fs.symlinkSync(file, file + ".symlink");
        unsafe.push(file + ".symlink");
      }
      for (const candidate of unsafe) {
        assert.throws(() => resolveDaemonAccessToken({
          platform, env: { CODING_LIGHT_ACCESS_TOKEN_FILE: candidate },
        }), /access token is unavailable/);
      }
      fs.unlinkSync(file + ".hardlink");
      let maximum = 0;
      options.onTokenRead = bytes => { maximum = Math.max(maximum, bytes); };
      assert.throws(() => options.tokenCache.get({
        ...options,
        afterTokenRead() {
          if (process.platform === "win32") fs.writeFileSync(file, rotated + "\n", { mode: 0o600 });
          else replace();
        },
      }), /access token is unavailable/);
      assert.ok(maximum <= 131);
      assert.equal(options.tokenCache.get(options), rotated);
      assert.ok(maximum <= 131);
    });

  test(label + " invalid environment token never falls through to a valid file", t => {
    const { options } = fixture(t);
    options.env.CODING_LIGHT_ACCESS_TOKEN = " " + initial + " ";
    options.onTokenRead = () => assert.fail("unexpected fallback read");
    assert.throws(() => resolveDaemonAccessToken(options), /CODING_LIGHT_ACCESS_TOKEN is invalid/);
  });

  for (const accepted of [true, false]) {
    test(label + " watcher retries a 401 once, replacement accepted = " + accepted, async t => {
      const { options, replace, rotated } = fixture(t);
      const requests = [];
      const [result] = await report([{ task_id: "rotation" }], {
        ...options,
        async fetchImpl(url, { body, headers }) {
          requests.push({ url, body, token: headers.Authorization });
          if (requests.length === 1) replace();
          const ok = accepted && requests.length > 1;
          return { ok, status: ok ? 200 : 401, json: async () => ({ ok }) };
        },
      });
      assert.deepEqual(requests.map(row => row.token), ["Bearer " + initial, "Bearer " + rotated]);
      assert.equal(requests[0].url, requests[1].url);
      assert.equal(requests[0].body, requests[1].body);
      assert.equal(result.ok, accepted);
    });
  }
}
