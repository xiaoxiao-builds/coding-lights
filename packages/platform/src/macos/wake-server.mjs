import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import {
  GROK_BUILD_WORKSPACE_WAKE_BYTE,
  resolveGrokBuildWorkspaceWakePath,
} from "@coding-lights/grok-build/workspace-wake";

function sameFile(left, right) {
  return left.dev === right.dev && left.ino === right.ino;
}

function wakeDirectoryChain(directory) {
  const chain = [];
  for (let current = directory; ; current = path.dirname(current)) {
    const stat = fs.lstatSync(current);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("unsafe wake directory");
    chain.push({ pathname: current, stat });
    if (path.dirname(current) === current) return chain;
  }
}

export function resolveMacosWakeLockCommand({
  env = process.env,
  platform = process.platform,
} = {}) {
  if (platform !== "darwin") throw new Error("wake locking requires macOS");
  const command = "/usr/bin/lockf";
  if (env.CODING_LIGHT_LOCKF_BIN && env.CODING_LIGHT_LOCKF_BIN !== command) throw new Error("wake lock command mismatch");
  if (fs.realpathSync(command) !== command) throw new Error("unsafe declared wake lock command");
  const executable = fs.lstatSync(command);
  if (!executable.isFile() || executable.isSymbolicLink() || executable.uid !== 0
    || (executable.mode & 0o022)) throw new Error("unsafe declared wake lock command");
  fs.accessSync(command, fs.constants.X_OK);
  for (let parent = path.dirname(command); ; parent = path.dirname(parent)) {
    const info = fs.lstatSync(parent);
    if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== 0 || (info.mode & 0o022)) {
      throw new Error("unsafe declared wake lock directory");
    }
    if (parent === path.dirname(parent)) break;
  }
  return command;
}

function acquireMonitorDirectoryLock(command, descriptor, { signal, spawnImpl, timeoutMs }) {
  if (signal.aborted) return Promise.reject(new Error("wake startup cancelled"));
  return new Promise((resolve, reject) => {
    let child;
    let failure;
    let timer;
    let killTimer;
    let settled = false;
    const terminate = () => {
      if (!child || settled || child.exitCode !== null || child.signalCode !== null) return;
      try { child.kill("SIGTERM"); } catch { /* Still wait for the child close/reap boundary. */ }
      killTimer ??= setTimeout(() => {
        if (!settled && child.exitCode === null && child.signalCode === null) {
          try { child.kill("SIGKILL"); } catch { /* A deadline cannot prove the OS reaped a child. */ }
        }
      }, 100);
    };
    const cancel = () => {
      failure ??= new Error("wake lock acquisition cancelled or timed out");
      terminate();
    };
    signal.addEventListener("abort", cancel, { once: true });
    try {
      child = spawnImpl(command, ["-s", "-t", "0", "3"], {
        shell: false,
        env: { LANG: "C", LC_ALL: "C" },
        stdio: ["ignore", "ignore", "ignore", descriptor],
      });
    } catch (error) {
      signal.removeEventListener("abort", cancel);
      reject(error);
      return;
    }
    child.on("error", (error) => { failure ??= error; terminate(); });
    child.once("close", (code, childSignal) => {
      settled = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      signal.removeEventListener("abort", cancel);
      if (failure || signal.aborted || code !== 0 || childSignal) {
        reject(failure ?? new Error("wake directory already owned or lock unavailable"));
      } else resolve();
    });
    timer = setTimeout(cancel, timeoutMs);
    if (signal.aborted || failure) cancel();
  });
}

export async function acquireMacosClaudePublisherLease({
  supportDirectory,
  env = process.env,
  signal,
} = {}) {
  signal?.throwIfAborted();
  const uid = process.getuid?.();
  if (!Number.isSafeInteger(uid) || !path.isAbsolute(supportDirectory ?? "")
    || path.normalize(supportDirectory) !== supportDirectory
    || fs.realpathSync(supportDirectory) !== supportDirectory) {
    throw new Error("unsafe Claude publisher support directory");
  }
  const directoryChain = wakeDirectoryChain(supportDirectory);
  const identity = directoryChain[0].stat;
  if (identity.uid !== uid || (identity.mode & 0o7777) !== 0o700) {
    throw new Error("unsafe Claude publisher directory ownership");
  }
  const lockCommand = resolveMacosWakeLockCommand({ env });
  const descriptor = fs.openSync(
    supportDirectory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW,
  );
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    fs.closeSync(descriptor);
  };
  const assertCurrent = () => {
    if (closed || !sameFile(identity, fs.fstatSync(descriptor))) {
      throw new Error("Claude publisher ownership lost");
    }
    for (const { pathname, stat } of directoryChain) {
      const current = fs.lstatSync(pathname);
      if (!sameFile(stat, current) || current.mode !== stat.mode || current.uid !== stat.uid) {
        throw new Error("Claude publisher directory changed");
      }
    }
  };
  try {
    assertCurrent();
    await acquireMonitorDirectoryLock(lockCommand, descriptor, {
      signal: signal ?? new AbortController().signal, spawnImpl: spawn, timeoutMs: 1000,
    });
    assertCurrent();
    return Object.freeze({ assertCurrent, close });
  } catch (error) {
    close();
    throw error;
  }
}

function probeWakeEndpoint(socketPath, signal) {
  if (signal.aborted) return Promise.reject(new Error("wake startup cancelled"));
  return new Promise((resolve, reject) => {
    const probe = net.createConnection(socketPath);
    let connected = false;
    const stop = () => probe.destroy();
    const timer = setTimeout(stop, 250);
    signal.addEventListener("abort", stop, { once: true });
    probe.once("connect", () => { connected = true; stop(); });
    probe.on("error", () => {});
    probe.once("close", () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
      if (signal.aborted) reject(new Error("wake startup cancelled"));
      else resolve(connected);
    });
  });
}

// This socket transports no payload or identity. It can only shorten the
// existing runner's sleep; neither admission nor failure creates a scan lane.
export async function createGrokBuildWorkspaceWakeServer({
  env = process.env,
  home,
  onWake,
  uid = process.getuid?.() ?? null,
  signal,
  spawnImpl = spawn,
  lockTimeoutMs = 1000,
  startupTimeoutMs = 2000,
} = {}) {
  const startedAt = performance.now();
  if (typeof onWake !== "function") throw new TypeError("wake callback required");
  if (!Number.isSafeInteger(uid) || uid < 0) throw new Error("wake owner unavailable");
  if (signal !== undefined && (typeof signal?.addEventListener !== "function"
    || typeof signal?.removeEventListener !== "function" || typeof signal?.aborted !== "boolean")) {
    throw new TypeError("wake signal must be an AbortSignal");
  }
  if (!Number.isSafeInteger(lockTimeoutMs) || lockTimeoutMs < 1 || lockTimeoutMs > 1000
    || !Number.isSafeInteger(startupTimeoutMs) || startupTimeoutMs < 1 || startupTimeoutMs > 2000) {
    throw new Error("unsafe wake startup deadline");
  }
  if (signal?.aborted) throw new Error("wake startup cancelled");
  const lockCommand = resolveMacosWakeLockCommand({ env });
  const socketPath = resolveGrokBuildWorkspaceWakePath({ home, env });
  const directory = path.dirname(socketPath);
  const bindPath = path.join(directory, "b.sock");
  if (Buffer.byteLength(socketPath) > 102 || Buffer.byteLength(bindPath) > 102) {
    throw new Error("wake endpoint path is too long");
  }
  const supportChain = wakeDirectoryChain(path.dirname(directory));
  const parent = supportChain[0].stat;
  if (!parent.isDirectory() || parent.isSymbolicLink() || parent.uid !== uid || (parent.mode & 0o022)) {
    throw new Error("unsafe wake support directory");
  }
  try { fs.mkdirSync(directory, { mode: 0o700 }); } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  const directoryChain = wakeDirectoryChain(directory);
  const directoryIdentity = directoryChain[0].stat;
  if (directoryIdentity.uid !== uid || (directoryIdentity.mode & 0o7777) !== 0o700) {
    throw new Error("unsafe wake directory ownership");
  }
  for (const before of supportChain) {
    const after = directoryChain.find((entry) => entry.pathname === before.pathname)?.stat;
    if (!after || !sameFile(before.stat, after) || before.stat.uid !== after.uid || before.stat.mode !== after.mode) {
      throw new Error("wake support directory changed");
    }
  }
  let descriptor = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  const validateDirectory = () => {
    for (const { pathname, stat } of directoryChain) {
      const current = fs.lstatSync(pathname);
      if (!sameFile(stat, current) || current.uid !== stat.uid || current.mode !== stat.mode
        || !current.isDirectory() || current.isSymbolicLink()) throw new Error("wake directory changed");
    }
    if (descriptor === null || !sameFile(directoryIdentity, fs.fstatSync(descriptor))) {
      throw new Error("wake directory descriptor changed");
    }
  };
  const startup = new AbortController();
  const remainingStartupMs = startupTimeoutMs - (performance.now() - startedAt);
  const startupTimer = setTimeout(() => startup.abort(), Math.max(1, remainingStartupMs));
  if (remainingStartupMs <= 0) startup.abort();
  const sockets = new Set();
  let identity;
  let stopping = false;
  let ready = false;
  let server;
  let closeOperation;
  let lockOperation;
  const endpoint = (pathname) => {
    try { return fs.lstatSync(pathname); } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
  };
  const safeSocket = (stat) => stat?.isSocket() && !stat.isSymbolicLink()
    && stat.uid === uid && !(stat.mode & 0o7000);
  const publishedPair = () => {
    validateDirectory();
    const bound = endpoint(bindPath);
    const published = endpoint(socketPath);
    if (!safeSocket(bound) || !safeSocket(published) || !sameFile(bound, published)
      || bound.nlink !== 2 || published.nlink !== 2
      || (bound.mode & 0o7777) !== 0o600 || (published.mode & 0o7777) !== 0o600) {
      throw new Error("unsafe published wake pair");
    }
    return bound;
  };
  const checkStartup = () => {
    if (performance.now() - startedAt >= startupTimeoutMs) startup.abort();
    if (startup.signal.aborted || stopping) throw new Error("wake startup cancelled");
    validateDirectory();
  };
  const removeOwnedEndpoint = () => {
    try {
      validateDirectory();
      const current = endpoint(socketPath);
      if (identity && current && sameFile(identity, current)) fs.unlinkSync(socketPath);
    } catch { /* Preserve replacement or unverified application paths. */ }
  };
  const close = () => {
    if (closeOperation) return closeOperation;
    stopping = true;
    ready = false;
    startup.abort();
    signal?.removeEventListener("abort", onAbort);
    clearTimeout(startupTimer);
    closeOperation = (async () => {
      await lockOperation?.catch(() => {});
      for (const socket of sockets) socket.destroy();
      removeOwnedEndpoint();
      if (server) {
        await new Promise((resolve) => server.close(() => resolve()));
      }
      fs.closeSync(descriptor);
      descriptor = null;
    })();
    return closeOperation;
  };
  const onAbort = () => {
    startup.abort();
    if (ready) void close().catch(() => {});
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  if (signal?.aborted) onAbort();
  const accept = (socket) => {
    if (!ready || stopping || sockets.size >= 8) { socket.destroy(); return; }
    sockets.add(socket);
    let bytes = 0;
    let valid = true;
    const deadline = setTimeout(() => socket.destroy(), 250);
    socket.on("data", (chunk) => {
      bytes += chunk.length;
      valid = valid && bytes === 1 && chunk[0] === GROK_BUILD_WORKSPACE_WAKE_BYTE;
      if (!valid) socket.destroy();
    });
    socket.once("end", () => {
      if (!stopping && valid && bytes === 1) {
        try {
          if (identity && sameFile(identity, publishedPair())) onWake();
        } catch { /* Optional wake is fail-open. */ }
      }
      socket.destroy();
    });
    socket.on("error", () => {});
    socket.once("close", () => { clearTimeout(deadline); sockets.delete(socket); });
  };
  try {
    checkStartup();
    lockOperation = acquireMonitorDirectoryLock(lockCommand, descriptor, {
      signal: startup.signal, spawnImpl, timeoutMs: lockTimeoutMs,
    });
    await lockOperation;
    checkStartup();
    const bound = endpoint(bindPath);
    const published = endpoint(socketPath);
    if (published) publishedPair();
    else if (bound && (!safeSocket(bound) || bound.nlink !== 1)) throw new Error("unsafe private wake residue");
    if (bound) {
      if (await probeWakeEndpoint(published ? socketPath : bindPath, startup.signal)) {
        throw new Error("wake endpoint already owned by a noncooperating listener");
      }
      checkStartup();
      const currentBound = endpoint(bindPath);
      const currentPublished = endpoint(socketPath);
      if (!safeSocket(currentBound) || currentBound.uid !== bound.uid || !sameFile(bound, currentBound)
        || currentBound.mode !== bound.mode || currentBound.nlink !== bound.nlink
        || Boolean(currentPublished) !== Boolean(published)
        || (published && (!safeSocket(currentPublished) || currentPublished.uid !== published.uid
          || !sameFile(published, currentPublished) || currentPublished.mode !== published.mode
          || currentPublished.nlink !== published.nlink))) throw new Error("wake residue changed");
      if (published) { checkStartup(); fs.unlinkSync(socketPath); }
      checkStartup();
      if (!sameFile(bound, fs.lstatSync(bindPath))) throw new Error("wake residue changed");
      fs.unlinkSync(bindPath);
    }
    checkStartup();
    server = net.createServer(accept);
    let cancelled;
    await new Promise((resolve, reject) => {
      cancelled = () => reject(new Error("wake startup cancelled"));
      startup.signal.addEventListener("abort", cancelled, { once: true });
      server.on("error", (error) => {
        if (!ready) reject(error);
        else void close().catch(() => {});
      });
      server.listen(bindPath, () => {
        try {
          checkStartup();
          identity = fs.lstatSync(bindPath);
          if (!safeSocket(identity) || identity.nlink !== 1) throw new Error("unsafe bound wake socket");
          checkStartup();
          fs.chmodSync(bindPath, 0o600);
          checkStartup();
          if (!sameFile(identity, fs.lstatSync(bindPath))) throw new Error("wake endpoint changed");
          fs.linkSync(bindPath, socketPath);
          checkStartup();
          if (!sameFile(identity, publishedPair())) throw new Error("wake endpoint changed");
          ready = true;
          resolve();
        } catch (error) { reject(error); }
      });
      if (startup.signal.aborted) cancelled();
    }).finally(() => startup.signal.removeEventListener("abort", cancelled));
    clearTimeout(startupTimer);
    return Object.freeze({ socketPath, close });
  } catch (error) {
    await close();
    throw error;
  }
}
