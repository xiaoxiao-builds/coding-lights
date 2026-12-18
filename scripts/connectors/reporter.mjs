import {spawn} from "node:child_process";

// A producer owns one queue. The host never awaits the helper or passes a raw event.
export function createReporter(helper, toolId) {
  const queue = [];
  let sending;

  function drain() {
    if (sending || !queue.length) return;
    const row = queue.shift();
    try {
      const child = spawn(helper, ["send", toolId, "installed"], {
        cwd: "/", env: {PATH: "/usr/bin:/bin"}, stdio: ["pipe", "ignore", "ignore"], timeout: 4000,
      });
      sending = child;
      const next = () => {
        if (sending !== child) return;
        sending = undefined;
        drain();
      };
      child.once("error", next);
      child.once("close", next);
      child.stdin.on("error", () => {});
      child.stdin.end(row);
      child.unref();
    } catch { sending = undefined; }
  }

  return ({session, cwd, event, completion, tty}) => {
    if (![session, cwd, event].every(v => typeof v === "string")
      || (completion !== undefined && typeof completion !== "string")
      || (tty !== undefined && typeof tty !== "string")) return;
    const row = JSON.stringify({session, cwd, event, completion, tty});
    if (Buffer.byteLength(row) > 16 * 1024) return;
    if (queue.length >= 128) queue.shift();
    queue.push(row);
    drain();
  };
}
