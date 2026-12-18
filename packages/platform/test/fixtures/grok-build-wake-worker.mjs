// Owned test child only: exercise the real server at native lifecycle boundaries.
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { createGrokBuildWorkspaceWakeServer } from "../../src/macos/monitor-supervisor.mjs";

if (process.argv[2] === "helper") {
  if (process.argv[3] === "late-success") {
    process.on("SIGTERM", () => setTimeout(() => process.exit(0), 20));
  } else {
    process.on("SIGTERM", () => {});
  }
  setInterval(() => {}, 1000);
  if (process.send) process.send({ ready: true });
  else process.stdout.write("ready\n");
} else {
  const keepAlive = setInterval(() => {}, 1000);
  process.once("message", async ({ directory, cut, mask = 0o077, failure }) => {
    let server;
    let nativeServer;
    const controller = new AbortController();
    try {
      if (!path.isAbsolute(directory) || !path.basename(directory).startsWith("cl-wake-")) {
        throw new Error("fixture requires its own temporary support directory");
      }
      const bindPath = path.join(directory, "grok-wake-v2", "b.sock");
      const publicPath = path.join(directory, "grok-wake-v2", "w.sock");
      const pause = (stage) => {
        if (stage !== cut) return;
        let mode = null;
        try { mode = fs.lstatSync(bindPath).mode & 0o7777; } catch (error) { if (error.code !== "ENOENT") throw error; }
        process.send({ stage, mode });
        // Only this child pauses. Parent verifies the live lock, kills and reaps it.
        const cells = new Int32Array(new SharedArrayBuffer(4));
        const until = Date.now() + 15_000;
        while (Date.now() < until) Atomics.wait(cells, 0, 0, 50);
        throw new Error("fixture parent did not terminate paused child");
      };
      const Pipe = process.binding("pipe_wrap").Pipe;
      const originalListen = Pipe.prototype.listen;
      Pipe.prototype.listen = function (...args) {
        Pipe.prototype.listen = originalListen;
        pause("bound");
        if (failure === "abort-bound") controller.abort();
        return Reflect.apply(originalListen, this, args);
      };
      const originalChmod = fs.chmodSync;
      fs.chmodSync = function (target, ...args) {
        if (target === bindPath && failure === "chmod") throw new Error("fixture chmod failure after native bind");
        const result = Reflect.apply(originalChmod, fs, [target, ...args]);
        if (target === bindPath) pause("chmod");
        return result;
      };
      const originalLink = fs.linkSync;
      fs.linkSync = function (source, target, ...args) {
        if (target === publicPath && failure === "link") throw new Error("fixture publication failure");
        const result = Reflect.apply(originalLink, fs, [source, target, ...args]);
        if (target === publicPath) pause("published");
        if (target === publicPath && failure === "abort-published") controller.abort();
        return result;
      };
      const originalUnlink = fs.unlinkSync;
      fs.unlinkSync = function (target, ...args) {
        const result = Reflect.apply(originalUnlink, fs, [target, ...args]);
        if (target === publicPath) pause("public-removed");
        return result;
      };
      const originalClose = net.Server.prototype.close;
      net.Server.prototype.close = function (callback) {
        return Reflect.apply(originalClose, this, [(...args) => {
          pause("native-closed");
          callback?.(...args);
        }]);
      };
      const originalCreateServer = net.createServer;
      net.createServer = function (...args) {
        nativeServer = Reflect.apply(originalCreateServer, net, args);
        return nativeServer;
      };
      process.umask(mask); // Child-only; the product must not change monitor-wide umask.
      server = await createGrokBuildWorkspaceWakeServer({
        env: { CODING_LIGHT_SUPPORT_DIR: directory }, signal: controller.signal, onWake() {},
      });
      if (failure === "late-error") {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error("late error did not close native server")), 2000);
          nativeServer.once("close", () => { clearTimeout(timer); resolve(); });
          nativeServer.emit("error", new Error("fixture late server error"));
        });
        await new Promise((resolve) => setImmediate(resolve));
        process.send({ error: "fixture late server error", closed: true });
        return;
      }
      if (cut === "public-removed" || cut === "native-closed") await server.close();
      else if (!cut) await server.close();
      process.send({ completed: true });
    } catch (error) {
      await server?.close();
      process.send({ error: error.message });
    } finally {
      // Failure proof must be observed while this process is alive: exiting
      // would let the OS hide a leaked native handle or directory descriptor.
      if (!failure) {
        clearInterval(keepAlive);
        process.disconnect();
      }
    }
  });
}
