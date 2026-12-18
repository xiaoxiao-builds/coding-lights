import assert from "node:assert/strict";
import { codingLightsRuntimeConfigDefaults } from "@coding-lights/shared";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { codexDesktopPresenceReports, runCodexPoll } from "./watcher.js";
import {
  CODEX_SETTINGS_QUOTA_MAX_BODY_BYTES,
  CODEX_SETTINGS_QUOTA_MAX_HEADER_BYTES,
  CODEX_USAGE_URL,
  CodexQuotaRefreshGate,
  httpsGetDirect,
  httpsGetViaHttpProxy,
  createCodexQuotaPublisher,
  quotaStatusFromCodexWhamUsage,
  readCodexQuotaStatusWithConfig,
} from "./quota-enhancer.js";
import { loadCodexWatcherRuntimeConfig } from "./watcher-runtime.js";
import {
  processRow,
  FakeQuotaSocket,
  writePrivateRuntimeConfig,
  codexDaemonTaskRow,
} from "./__tests__/watcher-fixture.js";

for (const scenario of ["slow quota", "CLI cwd failure", "quota delivery failure"] as const) {
  test(`Codex desktop presence reaches the daemon before quota settles (${scenario})`, async (t) => {
    const cliFailed = scenario === "CLI cwd failure";
    const desktop = processRow(90110, "??", "Thu Jul 30 09:00:00 2026", "/Applications/Codex.app/Contents/MacOS/Codex");
    const cli = processRow(90111, "ttys004", "Thu Jul 30 09:00:01 2026", "/usr/local/bin/codex");
    const rows = cliFailed ? [desktop, cli] : [{ ...desktop, pid: scenario === "slow quota" ? 90112 : 90113 }];
    const [presence] = codexDesktopPresenceReports(rows);
    const events: Array<{ task_id: string; status: string }> = [];
    const order: string[] = [];
    const projectId = "codex-old-project";
    const projects = cliFailed ? [{
      project_id: projectId,
      project_name: "Old CLI",
      repo_path: "/tmp/codex-fixture",
      tasks: [codexDaemonTaskRow({
        project_id: projectId,
        source: "codex-cli-adapter",
        task_id: "codex-cli-tty-ttys004-0123456789abcdef",
        cwd: "/tmp/codex-fixture",
        updated_at: "2026-07-30T09:00:01.000Z",
      })],
    }] : [];
    const previousToken = process.env.CODING_LIGHT_ACCESS_TOKEN;
    process.env.CODING_LIGHT_ACCESS_TOKEN = "f".repeat(43);
    t.after(() => {
      if (previousToken === undefined) delete process.env.CODING_LIGHT_ACCESS_TOKEN;
      else process.env.CODING_LIGHT_ACCESS_TOKEN = previousToken;
    });
    // Exercise real HTTP and assert the visible request order, independent of
    // how the adapter supplies the URL to node:http.
    const server = http.createServer(async (request, response) => {
      const route = request.url ?? "";
      order.push(route);
      let body = "";
      for await (const chunk of request) body += chunk;
      if (route === "/event") events.push(JSON.parse(body));
      response.end(JSON.stringify({ ok: true, data: projects }));
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const send = http.request;
    t.mock.method(http, "request", (options: http.RequestOptions, callback: (response: http.IncomingMessage) => void) =>
      send({ ...options, hostname: "127.0.0.1", port: address.port }, callback));

    let quotaStarted!: () => void;
    let finishQuota!: () => void;
    const started = new Promise<void>(resolve => { quotaStarted = resolve; });
    const finish = new Promise<void>(resolve => { finishQuota = resolve; });
    const sourceStates = new Map<string, string>();
    const pending = runCodexPoll({
      onSourceHealth: ({source, status}) => { sourceStates.set(source, status); },
      snapshot: { collectedAtMs: Date.now(), rows: rows },
      resolveProcessCwd: async () => { throw new Error("synthetic CLI cwd failure"); },
      publishQuota: async (_config, inUse) => {
        order.push(inUse ? "quota in use" : "quota idle");
        quotaStarted();
        await finish;
        if (scenario === "quota delivery failure") throw new Error("synthetic quota delivery failure");
      },
    });
    try {
      await Promise.race([started, pending.then(() => assert.fail("poll settled before quota"))]);
      assert.deepEqual(order, ["/projects", "/event", "quota in use"]);
      assert.deepEqual(events.map(({ task_id, status }) => ({ task_id, status })), [
        { task_id: presence.taskId, status: "idle" },
      ]);
    } finally {
      finishQuota();
    }
    assert.deepEqual(await pending, {
      activity: "present_idle",
      healthy: !cliFailed,
      watchActive: false,
    });
    assert.equal(sourceStates.get("codex.quota"), scenario === "quota delivery failure" ? "unavailable" : "available");
  });
}

test("public runtime defaults perform zero Codex quota network reads", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-public-runtime-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const configPath = writePrivateRuntimeConfig(root, {
    schemaVersion: 1,
    break: { videoFile: null },
    codex: {
      sessionAccessEnabled: false,
      localQuotaAccessEnabled: false,
      quotaNetworkAccessEnabled: false,
    },
  });
  const config = loadCodexWatcherRuntimeConfig(configPath);
  assert.equal(config.codexSessionAccessEnabled, false);
  assert.equal("codexLocalQuotaAccessEnabled" in config, false);
  assert.equal(config.codexQuotaNetworkAccessEnabled, false);

  let networkReads = 0;
  assert.deepEqual(await readCodexQuotaStatusWithConfig(config, {
    remote: async () => {
      networkReads += 1;
      return { attempted: true, ok: true, status: null };
    },
  }), { ok: true, value: null });
  assert.equal(networkReads, 0);
});

test("invalid runtime config is an explicit source failure, never a valid opt-out", async (t) => {
  const { inspectCodexWatcherRuntimeConfig } = await import("./watcher-runtime.js");
  assert.equal(typeof inspectCodexWatcherRuntimeConfig, "function");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-config-health-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const missing = inspectCodexWatcherRuntimeConfig(path.join(root, "missing.json"));
  assert.equal(missing.ok, true);
  const configPath = writePrivateRuntimeConfig(root, {
    schemaVersion: 1, break: { unexpected: true }, codex: { sessionAccessEnabled: true },
  });
  const rejected = inspectCodexWatcherRuntimeConfig(configPath);
  assert.equal(rejected.ok, false);
  assert.equal(rejected.config.codexSessionAccessEnabled, false);
  assert.equal(rejected.config.codexQuotaNetworkAccessEnabled, false);
  assert.equal(JSON.stringify(rejected).includes("unexpected"), false);
  writePrivateRuntimeConfig(root, { schemaVersion: 1, codex: { sessionAccessEnabled: false } });
  assert.equal(inspectCodexWatcherRuntimeConfig(configPath).ok, true);
  if (typeof process.getuid === "function") {
    fs.chmodSync(configPath, 0o640);
    assert.equal(inspectCodexWatcherRuntimeConfig(configPath).ok, false);
  }
});

test("only an explicit private runtime config can enable the Codex quota network reader", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-private-runtime-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const configPath = writePrivateRuntimeConfig(root, {
    schemaVersion: 1,
    codex: {
      sessionAccessEnabled: true,
      localQuotaAccessEnabled: false,
      quotaNetworkAccessEnabled: true,
    },
  });
  const config = loadCodexWatcherRuntimeConfig(configPath);
  let networkReads = 0;
  await readCodexQuotaStatusWithConfig(config, {
    remote: async () => {
      networkReads += 1;
      return { attempted: true, ok: true, status: null };
    },
  });
  assert.equal(config.codexSessionAccessEnabled, true);
  assert.equal(networkReads, 1);
});

test("destroys an oversized direct Codex quota response before accumulating it", async () => {
  const response = new FakeQuotaSocket() as FakeQuotaSocket & {
    statusCode: number;
    headers: Record<string, string>;
  };
  response.statusCode = 200;
  response.headers = {};
  const request = new FakeQuotaSocket() as FakeQuotaSocket & { end(): void };
  request.end = () => {};
  const requestFactory = ((_url: unknown, _options: unknown, onResponse: (value: unknown) => void) => {
    queueMicrotask(() => {
      onResponse(response);
      response.emit("data", Buffer.alloc(CODEX_SETTINGS_QUOTA_MAX_BODY_BYTES + 1));
    });
    return request;
  }) as unknown as typeof import("node:https").request;

  await assert.rejects(
    httpsGetDirect(CODEX_USAGE_URL, {}, requestFactory),
    /body exceeded the bounded response limit/u,
  );
  assert.equal(response.destroyed, true);
  assert.equal(request.destroyed, true);
});

test("destroys an oversized Codex proxy CONNECT header without retaining it", async () => {
  const proxySocket = new FakeQuotaSocket();
  const tlsSocket = new FakeQuotaSocket();
  const promise = httpsGetViaHttpProxy(
    CODEX_USAGE_URL,
    {},
    { host: "proxy.invalid", port: 8080 },
    {
      connect: () => proxySocket as never,
      tlsConnect: () => tlsSocket as never,
    },
  );
  queueMicrotask(() => {
    proxySocket.emit("connect");
    proxySocket.emit("data", Buffer.alloc(CODEX_SETTINGS_QUOTA_MAX_HEADER_BYTES + 1, 0x61));
  });

  await assert.rejects(promise, /proxy CONNECT header exceeded the bounded response limit/u);
  assert.equal(proxySocket.destroyed, true);
  assert.equal(tlsSocket.writes.length, 0);
});

test("destroys a proxy TLS response whose declared Codex quota body is oversized", async () => {
  const proxySocket = new FakeQuotaSocket();
  const tlsSocket = new FakeQuotaSocket();
  const promise = httpsGetViaHttpProxy(
    CODEX_USAGE_URL,
    {},
    { host: "proxy.invalid", port: 8080 },
    {
      connect: () => proxySocket as never,
      tlsConnect: (_options, callback) => {
        queueMicrotask(() => {
          callback();
          tlsSocket.emit("data", Buffer.from([
            "HTTP/1.1 200 OK",
            `Content-Length: ${CODEX_SETTINGS_QUOTA_MAX_BODY_BYTES + 1}`,
            "",
            "",
          ].join("\r\n")));
        });
        return tlsSocket as never;
      },
    },
  );
  queueMicrotask(() => {
    proxySocket.emit("connect");
    proxySocket.emit("data", Buffer.from("HTTP/1.1 200 Connection Established\r\n\r\n"));
  });

  await assert.rejects(promise, /proxy TLS body exceeded the bounded response limit/u);
  assert.equal(tlsSocket.destroyed, true);
  assert.equal(proxySocket.destroyed, true);
});

test("destroys an oversized chunked Codex quota body on the proxy TLS stream", async () => {
  const proxySocket = new FakeQuotaSocket();
  const tlsSocket = new FakeQuotaSocket();
  const oversizedChunk = Buffer.alloc(CODEX_SETTINGS_QUOTA_MAX_BODY_BYTES + 1, 0x61);
  const promise = httpsGetViaHttpProxy(
    CODEX_USAGE_URL,
    {},
    { host: "proxy.invalid", port: 8080 },
    {
      connect: () => proxySocket as never,
      tlsConnect: (_options, callback) => {
        queueMicrotask(() => {
          callback();
          tlsSocket.emit("data", Buffer.concat([
            Buffer.from("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n"),
            Buffer.from(`${oversizedChunk.length.toString(16)}\r\n`),
            oversizedChunk,
            Buffer.from("\r\n0\r\n\r\n"),
          ]));
        });
        return tlsSocket as never;
      },
    },
  );
  queueMicrotask(() => {
    proxySocket.emit("connect");
    proxySocket.emit("data", Buffer.from("HTTP/1.1 200 Connection Established\r\n\r\n"));
  });

  await assert.rejects(promise, /proxy TLS body exceeded the bounded response limit/u);
  assert.equal(tlsSocket.destroyed, true);
  assert.equal(proxySocket.destroyed, true);
});

test("unsafe or token-bearing runtime config files fail closed", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-unsafe-runtime-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const configPath = writePrivateRuntimeConfig(root, {
    schemaVersion: 1,
    codex: { quotaNetworkAccessEnabled: true, accessToken: "must-not-be-accepted" },
  });
  assert.equal(loadCodexWatcherRuntimeConfig(configPath).codexQuotaNetworkAccessEnabled, false);

  fs.writeFileSync(
    configPath,
    `{"schemaVersion":1,"codex":{"quotaNetworkAccessEnabled":false,"quotaNetworkAccessEnabled":true}}\n`,
  );
  if (typeof process.getuid === "function") fs.chmodSync(configPath, 0o600);
  assert.equal(loadCodexWatcherRuntimeConfig(configPath).codexQuotaNetworkAccessEnabled, false);

  if (typeof process.getuid === "function") {
    fs.writeFileSync(configPath, JSON.stringify({
      schemaVersion: 1,
      codex: { quotaNetworkAccessEnabled: true },
    }));
    fs.chmodSync(configPath, 0o640);
    assert.equal(loadCodexWatcherRuntimeConfig(configPath).codexQuotaNetworkAccessEnabled, false);

    fs.chmodSync(configPath, 0o600);
    fs.linkSync(configPath, path.join(root, "runtime-copy.json"));
    assert.equal(loadCodexWatcherRuntimeConfig(configPath).codexQuotaNetworkAccessEnabled, false);
  }
});

test("invalid UTF-8 and oversized runtime configs fail closed", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-malformed-runtime-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const configPath = path.join(root, "runtime.json");

  fs.writeFileSync(configPath, Buffer.from([
    ...Buffer.from('{"schemaVersion":1,"break":{"videoFile":"bad'),
    0xff,
    ...Buffer.from('.mp4"},"codex":{"quotaNetworkAccessEnabled":true}}'),
  ]), { mode: 0o600 });
  if (typeof process.getuid === "function") fs.chmodSync(configPath, 0o600);
  assert.equal(loadCodexWatcherRuntimeConfig(configPath).codexQuotaNetworkAccessEnabled, false);

  fs.writeFileSync(configPath, Buffer.alloc(64 * 1024 + 1, 0x20), { mode: 0o600 });
  if (typeof process.getuid === "function") fs.chmodSync(configPath, 0o600);
  assert.equal(loadCodexWatcherRuntimeConfig(configPath).codexQuotaNetworkAccessEnabled, false);
});

test("Codex structured usage distinguishes warning from explicit blocking", () => {
  const usage = (usedPercent: number, limitReached = false) => ({
    rate_limit: {
      limit_reached: limitReached,
      primary_window: { used_percent: usedPercent },
    },
  });
  assert.deepEqual(quotaStatusFromCodexWhamUsage(usage(43)), { windows: [{key: "five_hour", remaining_percent: 57}] });
  assert.equal(quotaStatusFromCodexWhamUsage(usage(93, true))?.blocked, true);
  assert.equal(quotaStatusFromCodexWhamUsage({rate_limit_reached_type: {type: "rate_limit_reached"}})?.blocked, true);
  assert.equal(quotaStatusFromCodexWhamUsage({rate_limit_reached_type: {type: "unknown"}}), null);
  assert.deepEqual(quotaStatusFromCodexWhamUsage({
    rate_limit: {primary_window: {used_percent: 42}, secondary_window: {remaining_percent: 0.25, reset_at: 1900000000}},
    additional_rate_limits: [{rate_limit: {limit_reached: true}}],
  }), { windows: [{key: "five_hour", remaining_percent: 58}, {key: "seven_day", remaining_percent: 0.25, reset_at: 1900000000}],
    additional_limited: true });
});

test("wham maps actual durations including a single Pro weekly window", () => {
  for (const [seconds, expected] of [[18_000, "five_hour"], [86_400, "five_hour"], [172_800, "five_hour"],
    [172_801, "seven_day"], [259_200, "seven_day"], [604_800, "seven_day"]] as const) {
    const rate_limit = {primary_window: {remaining_percent: 75, limit_window_seconds: seconds}};
    assert.deepEqual(quotaStatusFromCodexWhamUsage({rate_limit})?.windows, [{key: expected, remaining_percent: 75}]);
  }
});

test("wham keeps the tighter matching window, then the later reset, in either order", () => {
  const tight = {remaining_percent: 12, limitWindowSeconds: 604_800, reset_at: 3_000};
  for (const other of [{...tight, remaining_percent: 75, reset_at: 4_000}, {...tight, reset_at: 2_000}]) {
    for (const [primary_window, secondary_window] of [[tight, other], [other, tight]]) {
      const rate_limit = {primary_window, secondary_window};
      assert.deepEqual(quotaStatusFromCodexWhamUsage({rate_limit})?.windows,
        [{key: "seven_day", remaining_percent: 12, reset_at: 3_000}]);
    }
  }
});

test("caches successful Codex quota reads for two minutes", async () => {
  const gate = new CodexQuotaRefreshGate<string>();
  let loads = 0;
  const load = async () => {
    loads += 1;
    return { ok: true as const, value: `snapshot-${loads}` };
  };

  assert.equal(await gate.read(1_000, load), "snapshot-1");
  assert.equal(await gate.read(120_999, load), "snapshot-1");
  assert.equal(loads, 1);
  assert.equal(await gate.read(121_000, load), "snapshot-2");
  assert.equal(loads, 2);
});

test("Codex quota cache changes immediately with the authenticated account", async () => {
  const gate = new CodexQuotaRefreshGate<string>();
  let loads = 0;
  const load = async () => ({ ok: true, value: `account-${++loads}` });
  assert.equal(await gate.readForIdentity("account-a", 1_000, load), "account-1");
  assert.equal(await gate.readForIdentity("account-a", 1_100, load), "account-1");
  assert.equal(await gate.readForIdentity("account-b", 1_200, load), "account-2");
  assert.equal(await gate.readForIdentity(null, 1_300, load), null);
  assert.equal(await gate.readForIdentity("account-a", 1_400, load), "account-3");
});

test("backs off failed Codex quota reads and limits the fallback loader", async () => {
  const gate = new CodexQuotaRefreshGate<string>();
  let loads = 0;
  const load = async () => {
    loads += 1;
    return { ok: false as const, value: null };
  };

  assert.equal(await gate.read(0, load), null);
  assert.equal(await gate.read(119_999, load), null);
  assert.equal(loads, 1);
  assert.equal(await gate.read(120_000, load), null);
  assert.equal(await gate.read(359_999, load), null);
  assert.equal(loads, 2);
  assert.equal(await gate.read(360_000, load), null);
  assert.equal(loads, 3);
});

test("backs off a thrown Codex quota loader without failing the status poll", async () => {
  const gate = new CodexQuotaRefreshGate<string>();
  let loads = 0;
  const load = async (): Promise<{ ok: boolean; value: string | null }> => {
    loads += 1;
    throw new Error("quota endpoint unavailable");
  };

  assert.equal(await gate.read(0, load), null);
  assert.equal(await gate.read(119_999, load), null);
  assert.equal(loads, 1);
});

test("absent reset drops cached quota and ignores stale in-flight completions on reappear", async () => {
  const gate = new CodexQuotaRefreshGate<string>();
  assert.equal(await gate.read(0, async () => ({ ok: true, value: "old" })), "old");

  gate.reset();
  assert.equal(await gate.read(1, async () => ({ ok: true, value: "fresh" })), "fresh");

  gate.reset();
  let resolveStale: ((value: { ok: boolean; value: string | null }) => void) | undefined;
  const stale = gate.read(2, () => new Promise((resolve) => {
    resolveStale = resolve;
  }));
  gate.reset();
  let resolveCurrent: ((value: { ok: boolean; value: string | null }) => void) | undefined;
  const current = gate.read(3, () => new Promise((resolve) => {
    resolveCurrent = resolve;
  }));

  resolveStale?.({ ok: true, value: "must-not-revive" });
  assert.equal(await stale, null);
  resolveCurrent?.({ ok: true, value: "reappeared" });
  assert.equal(await current, "reappeared");
  assert.equal(await gate.read(4, async () => ({ ok: true, value: "unexpected" })), "reappeared");
});

test("keeps the authenticated Codex usage target fixed to the official endpoint", () => {
  assert.equal(CODEX_USAGE_URL, "https://chatgpt.com/backend-api/wham/usage");
});

test("quota publisher samples an unmapped CLI, checks a blocked reset after exit and clears a changed login", async () => {
  const config = {...codingLightsRuntimeConfigDefaults(), codexQuotaNetworkAccessEnabled: true};
  let now = 1_000_000, remaining = 0, reads = 0;
  let accountId = "first";
  const events: Array<{clear?: true; sample?: {windows: Array<{remaining_percent: number}>}; in_use?: boolean}> = [];
  const publish = createCodexQuotaPublisher({
    readConfig: () => config, now: () => now,
    readAuth: () => ({accessToken: "synthetic", accountId, generation: (accountId === "first" ? "a" : "b").repeat(32)}),
    remote: async () => {
      reads++;
      return {attempted: true, ok: true, status: {windows: [
        {key: "five_hour", remaining_percent: remaining, reset_at: 4000}, {key: "seven_day", remaining_percent: 88},
      ]}};
    }, deliver: async event => { events.push(event); },
  });
  await publish(config, false);
  assert.equal(reads, 1);
  await publish(config, true);
  await publish(config, true);
  assert.equal(reads, 1);
  await publish(config, false);
  now += 3_000_000;
  remaining = 55;
  await publish(config, false);
  assert.equal(reads, 2);
  assert.equal(events.at(-1)?.sample?.windows[0].remaining_percent, 55);
  accountId = "second";
  await publish(config, true);
  assert.ok(events.slice(-3).some(e => e.clear));
  await publish({...config, codexQuotaNetworkAccessEnabled: false}, false);
  assert.equal(events.at(-1)?.clear, true);
});

test("quota starts on idle enable, keeps a 15-minute idle cadence and resumes the two-minute active cadence", async () => {
  const config = codingLightsRuntimeConfigDefaults();
  let now = 0;
  let authenticated = false;
  const attempts: number[] = [];
  const publish = createCodexQuotaPublisher({
    readConfig: () => config, now: () => now, deliver: async () => {},
    readAuth: () => authenticated ? {accessToken: "synthetic", generation: "a".repeat(32)} : null,
    remote: async () => {
      attempts.push(now);
      return {attempted: true, ok: true, status: {windows: [{key: "seven_day", remaining_percent: 40}]}};
    },
  });
  await publish(config, false);
  config.codexQuotaNetworkAccessEnabled = true;
  await publish(config, false);
  assert.deepEqual(attempts, []);
  authenticated = true;
  for (let minute = 0; minute <= 46; minute++) {
    now = minute * 60_000;
    await publish(config, false);
  }
  assert.deepEqual(attempts, [0, 15, 30, 45].map(minute => minute * 60_000));
  await publish(config, true);
  assert.equal(attempts.length, 4);
  now += 60_000;
  await publish(config, true);
  assert.equal(attempts.at(-1), now);
  config.codexQuotaNetworkAccessEnabled = false;
  await publish(config, false);
  now++;
  config.codexQuotaNetworkAccessEnabled = true;
  await publish(config, false);
  assert.equal(attempts.at(-1), now);
});
