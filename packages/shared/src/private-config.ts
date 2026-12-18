import fs from "node:fs";
import path from "node:path";
import { codingLightsRuntimeConfigDefaults, parseCodingLightsRuntimeConfigText } from "./runtime-config.js";

const snapshot = (value: fs.Stats) => [value.dev, value.ino, value.mode, value.uid, value.nlink, value.size, value.mtimeMs, value.ctimeMs].join(":");

/** Strict private opt-ins only; invalid, replaced or linked files disable all readers. */
export function readPrivateRuntimeConfig({env = process.env, fsImpl = fs} = {}) {
  const text = readPrivateTextFile(env.CODING_LIGHT_RUNTIME_CONFIG_FILE, fsImpl);
  const result = text === undefined ? undefined : parseCodingLightsRuntimeConfigText(text);
  return result?.ok ? result.config : codingLightsRuntimeConfigDefaults();
}

export function readPrivateTextFile(filename: string | undefined, fsImpl = fs) {
  if (typeof filename !== "string" || !path.isAbsolute(filename) || path.normalize(filename) !== filename) return;
  let fd;
  try {
    const before = fsImpl.lstatSync(filename);
    if (!before.isFile() || before.isSymbolicLink() || before.uid !== process.getuid?.()
      || before.nlink !== 1 || (before.mode & 0o777) !== 0o600 || before.size > 64 * 1024 || before.size < 0
      || typeof fs.constants.O_NOFOLLOW !== "number") return;
    fd = fsImpl.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    if (snapshot(fsImpl.fstatSync(fd)) !== snapshot(before)) return;
    const bytes = Buffer.alloc(before.size);
    const count = fsImpl.readSync(fd, bytes, 0, bytes.length, 0);
    if (count !== bytes.length || snapshot(fsImpl.fstatSync(fd)) !== snapshot(before)
      || snapshot(fsImpl.lstatSync(filename)) !== snapshot(before)) return;
    const text = new TextDecoder("utf-8", {fatal: true}).decode(bytes);
    const openFd = fd;
    fd = undefined;
    fsImpl.closeSync(openFd);
    return text;
  } catch {
    return;
  } finally {
    if (fd !== undefined) {
      try { fsImpl.closeSync(fd); } catch { /* ignore close error on failure path */ }
    }
  }
}
