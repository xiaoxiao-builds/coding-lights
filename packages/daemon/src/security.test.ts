import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  defaultAccessTokenFile,
  isLoopbackHost,
  loadOrCreateAccessToken,
} from "./security.js";

const originalEnvToken = process.env.CODING_LIGHT_ACCESS_TOKEN;
const tempPaths: string[] = [];

function makeTempDir(prefix: string): string {
  const tempPath = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempPaths.push(tempPath);
  return tempPath;
}

afterEach(() => {
  vi.restoreAllMocks();
  const cleanupErrors: unknown[] = [];
  for (const tempPath of tempPaths.splice(0).reverse()) {
    try {
      fs.rmSync(tempPath, { recursive: true, force: true });
    } catch (error) {
      cleanupErrors.push(error);
    }
  }
  if (originalEnvToken === undefined) delete process.env.CODING_LIGHT_ACCESS_TOKEN;
  else process.env.CODING_LIGHT_ACCESS_TOKEN = originalEnvToken;
  if (cleanupErrors.length > 0) {
    throw new AggregateError(cleanupErrors, "Failed to clean up daemon security test resources");
  }
});

describe("daemon access token storage", () => {
  it("uses a source-only namespace unless an explicit token path is supplied", () => {
    expect(defaultAccessTokenFile({
      platform: "darwin",
      homeDir: "/Users/example",
      env: {},
    })).toBe("/Users/example/Library/Application Support/CodingLightsSource/daemon-access-token");
    expect(defaultAccessTokenFile({
      platform: "win32",
      homeDir: "C:\\Users\\example",
      env: { LOCALAPPDATA: "C:\\Users\\example\\AppData\\Local" },
    })).toBe("C:\\Users\\example\\AppData\\Local\\CodingLightsSource\\daemon-access-token");
    expect(defaultAccessTokenFile({
      platform: "linux",
      homeDir: "/home/example",
      env: {},
    })).toBe("/home/example/.coding-lights-source/daemon-access-token");
  });

  it("derives storage from private support while preserving explicit token and file precedence", () => {
    const support = makeTempDir("cl-token-support-");
    const explicit = path.join(support, "explicit-token");
    const direct = "D".repeat(43);
    try {
      vi.stubEnv("CODING_LIGHT_APP_SUPPORT_DIR", support);
      vi.stubEnv("CODING_LIGHT_ACCESS_TOKEN_FILE", explicit);
      vi.stubEnv("CODING_LIGHT_ACCESS_TOKEN", direct);
      expect(loadOrCreateAccessToken()).toBe(direct);
      expect(fs.existsSync(explicit)).toBe(false);
      vi.stubEnv("CODING_LIGHT_ACCESS_TOKEN", "");
      const fromFile = loadOrCreateAccessToken();
      expect(fs.readFileSync(explicit, "utf8").trim()).toBe(fromFile);
      vi.stubEnv("CODING_LIGHT_ACCESS_TOKEN_FILE", "");
      const derived = loadOrCreateAccessToken();
      expect(fs.readFileSync(path.join(support, "daemon-access-token"), "utf8").trim()).toBe(derived);
      expect(derived).not.toBe(fromFile);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("creates a strong token once and reuses it", () => {
    delete process.env.CODING_LIGHT_ACCESS_TOKEN;
    const root = makeTempDir("coding-lights-token-");
    const tokenFile = path.join(root, "private", "daemon-access-token");

    const first = loadOrCreateAccessToken({ accessTokenFile: tokenFile });
    const second = loadOrCreateAccessToken({ accessTokenFile: tokenFile });

    expect(first).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(second).toBe(first);
    expect(fs.readFileSync(tokenFile, "utf8")).toBe(`${first}\n`);
    if (process.platform !== "win32") {
      expect(fs.statSync(tokenFile).mode & 0o777).toBe(0o600);
    }
  });

  it("does not create, rewrite, or chmod an existing valid token", () => {
    delete process.env.CODING_LIGHT_ACCESS_TOKEN;
    const root = makeTempDir("coding-lights-token-read-only-");
    const tokenFile = path.join(root, "daemon-access-token");
    const token = "D".repeat(43);
    fs.writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });
    const before = fs.statSync(tokenFile, { bigint: true });
    const mkdir = vi.spyOn(fs, "mkdirSync");
    const writeFile = vi.spyOn(fs, "writeFileSync");
    const chmod = vi.spyOn(fs, "chmodSync");
    const fchmod = vi.spyOn(fs, "fchmodSync");

    expect(loadOrCreateAccessToken({ accessTokenFile: tokenFile })).toBe(token);
    expect(loadOrCreateAccessToken({ accessTokenFile: tokenFile })).toBe(token);

    expect(mkdir).not.toHaveBeenCalled();
    expect(writeFile).not.toHaveBeenCalled();
    expect(chmod).not.toHaveBeenCalled();
    expect(fchmod).not.toHaveBeenCalled();
    const after = fs.statSync(tokenFile, { bigint: true });
    expect(after.mtimeNs).toBe(before.mtimeNs);
    expect(after.ctimeNs).toBe(before.ctimeNs);
  });

  it.skipIf(process.platform === "win32")("does not change permissions on a custom parent directory", () => {
    delete process.env.CODING_LIGHT_ACCESS_TOKEN;
    const root = makeTempDir("coding-lights-token-parent-");
    fs.chmodSync(root, 0o755);

    loadOrCreateAccessToken({ accessTokenFile: path.join(root, "daemon-access-token") });

    expect(fs.statSync(root).mode & 0o777).toBe(0o755);
  });

  it("fails closed for an invalid explicit environment token", () => {
    process.env.CODING_LIGHT_ACCESS_TOKEN = "weak-token";
    expect(() => loadOrCreateAccessToken({
      accessTokenFile: path.join(os.tmpdir(), "must-not-fallback"),
    })).toThrow("CODING_LIGHT_ACCESS_TOKEN is invalid");
  });

  it.skipIf(process.platform === "win32")("rejects a symbolic-link token file", () => {
    delete process.env.CODING_LIGHT_ACCESS_TOKEN;
    const root = makeTempDir("coding-lights-token-link-");
    const target = path.join(root, "target");
    const tokenFile = path.join(root, "daemon-access-token");
    fs.writeFileSync(target, `${"C".repeat(43)}\n`, { mode: 0o600 });
    fs.symlinkSync(target, tokenFile);

    expect(() => loadOrCreateAccessToken({ accessTokenFile: tokenFile })).toThrow("regular file");
  });

  it.skipIf(process.platform === "win32")("rejects hard-linked token files", () => {
    delete process.env.CODING_LIGHT_ACCESS_TOKEN;
    const root = makeTempDir("coding-lights-token-hardlink-");
    const original = path.join(root, "original");
    const tokenFile = path.join(root, "daemon-access-token");
    fs.writeFileSync(original, `${"E".repeat(43)}\n`, { mode: 0o600 });
    fs.linkSync(original, tokenFile);

    expect(() => loadOrCreateAccessToken({ accessTokenFile: tokenFile })).toThrow("single-link");
  });

  it("rejects token files larger than 130 bytes", () => {
    delete process.env.CODING_LIGHT_ACCESS_TOKEN;
    const root = makeTempDir("coding-lights-token-oversize-");
    const tokenFile = path.join(root, "daemon-access-token");
    fs.writeFileSync(tokenFile, "F".repeat(131), { mode: 0o600 });

    expect(() => loadOrCreateAccessToken({ accessTokenFile: tokenFile })).toThrow("small");
  });

  it.skipIf(process.platform === "win32")("rejects an existing token with non-0600 mode without repairing it", () => {
    delete process.env.CODING_LIGHT_ACCESS_TOKEN;
    const root = makeTempDir("coding-lights-token-mode-");
    const tokenFile = path.join(root, "daemon-access-token");
    fs.writeFileSync(tokenFile, `${"G".repeat(43)}\n`, { mode: 0o644 });
    fs.chmodSync(tokenFile, 0o644);

    expect(() => loadOrCreateAccessToken({ accessTokenFile: tokenFile })).toThrow("0600");
    expect(fs.statSync(tokenFile).mode & 0o777).toBe(0o644);
  });

  it("rejects a path replaced while its descriptor is being read", () => {
    delete process.env.CODING_LIGHT_ACCESS_TOKEN;
    const root = makeTempDir("coding-lights-token-race-");
    const tokenFile = path.join(root, "daemon-access-token");
    const replacement = path.join(root, "replacement");
    fs.writeFileSync(tokenFile, `${"H".repeat(43)}\n`, { mode: 0o600 });
    fs.writeFileSync(replacement, `${"I".repeat(43)}\n`, { mode: 0o600 });
    const originalFstat = fs.fstatSync.bind(fs);
    let calls = 0;
    const fstat = vi.spyOn(fs, "fstatSync").mockImplementation(((...args: Parameters<typeof fs.fstatSync>) => {
      calls += 1;
      if (calls === 2) fs.renameSync(replacement, tokenFile);
      return originalFstat(...args);
    }) as typeof fs.fstatSync);

    expect(() => loadOrCreateAccessToken({ accessTokenFile: tokenFile })).toThrow("changed");
    expect(fstat).toHaveBeenCalledTimes(2);
  });
});

describe("request boundary helpers", () => {
  it.each([
    [undefined, false],
    ["localhost", true],
    ["localhost:8765", true],
    ["127.0.0.1:8765", true],
    ["[::1]:8765", true],
    ["127.0.0.2:8765", false],
    ["localhost.evil.example", false],
    ["evil.example", false],
  ])("classifies Host %s", (host, expected) => {
    expect(isLoopbackHost(host)).toBe(expected);
  });
});
