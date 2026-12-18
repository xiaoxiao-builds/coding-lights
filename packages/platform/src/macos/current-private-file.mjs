import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import path from "node:path";
import { JSON_INTEGER, selectCurrentJson } from "@coding-lights/shared/selective-json";
import { parseCodingLightsRuntimeConfigText } from "@coding-lights/shared";

const snapshot = value => [value.dev, value.ino, value.mode, value.uid, value.nlink,
  value.size, value.mtimeNs, value.ctimeNs].join(":");
const directoryIdentity = value => [value.dev, value.ino, value.mode, value.uid].join(":");

async function trustedParentIdentities(filename, uid, signal) {
  const checked = [];
  const components = path.dirname(filename).split("/").filter(Boolean);
  let prefix = "/";
  for (const name of ["", ...components]) {
    signal?.throwIfAborted();
    prefix = path.join(prefix, name);
    try {
      const value = await lstat(prefix, { bigint: true });
      if (!value.isDirectory() || (value.uid !== uid && value.uid !== 0n)
        || (value.mode & 0o022n) !== 0n) return null;
      checked.push(directoryIdentity(value));
    } catch (error) {
      if (error.code === "ENOENT") return { missing: true, checked };
      throw error;
    }
  }
  return { missing: false, checked };
}

/** Private file tri-state. A trusted missing path can establish absence. */
export async function readCurrentPrivateFile(filename, { signal, maxBytes, validateParents = false } = {}) {
  if (typeof filename !== "string" || !path.isAbsolute(filename) || path.normalize(filename) !== filename
    || typeof constants.O_NOFOLLOW !== "number" || typeof process.getuid !== "function") return { kind: "unavailable" };
  const uid = BigInt(process.getuid());
  let handle;
  try {
    signal?.throwIfAborted();
    const parents = validateParents ? await trustedParentIdentities(filename, uid, signal) : undefined;
    if (parents === null) return { kind: "unavailable" };
    const parentsMatch = async () => {
      if (!validateParents) return true;
      const after = await trustedParentIdentities(filename, uid, signal);
      return after !== null && after.missing === parents.missing
        && after.checked.join("/") === parents.checked.join("/");
    };
    if (parents?.missing) {
      return { kind: await parentsMatch() ? "missing" : "unavailable" };
    }
    let value;
    try {
      value = await lstat(filename, { bigint: true });
    } catch (error) {
      if (error.code === "ENOENT" && await parentsMatch()) return { kind: "missing" };
      throw error;
    }
    if (!value.isFile() || value.uid !== uid || value.nlink !== 1n
      || (value.mode & 0o777n) !== 0o600n || value.size <= 0n || value.size > BigInt(maxBytes)) {
      return { kind: "unavailable" };
    }
    const before = snapshot(value);
    signal?.throwIfAborted();
    handle = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (snapshot(await handle.stat({ bigint: true })) !== before || !await parentsMatch()
      || snapshot(await lstat(filename, { bigint: true })) !== before) return { kind: "unavailable" };
    const bytes = Buffer.alloc(Number(value.size));
    let offset = 0;
    while (offset < bytes.length) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) return { kind: "unavailable" };
      offset += bytesRead;
    }
    signal?.throwIfAborted();
    if (snapshot(await handle.stat({ bigint: true })) !== before
      || snapshot(await lstat(filename, { bigint: true })) !== before || !await parentsMatch()) return { kind: "unavailable" };
    signal?.throwIfAborted();
    return { kind: "read", bytes };
  } catch {
    signal?.throwIfAborted();
    return { kind: "unavailable" };
  } finally {
    if (handle) await handle.close().catch(() => {});
  }
}

export async function readCurrentRuntimeConfig({ env = process.env, signal } = {}) {
  const value = await readCurrentPrivateFile(env.CODING_LIGHT_RUNTIME_CONFIG_FILE, {
    maxBytes: 64 * 1024, signal,
  });
  if (value.kind !== "read"
    || selectCurrentJson(value.bytes, { schemaVersion: JSON_INTEGER }, { maxBytes: 64 * 1024 })?.schemaVersion !== 1) return null;
  const parsed = parseCodingLightsRuntimeConfigText(value.bytes.toString("utf8"));
  return parsed.ok ? parsed.config : null;
}
