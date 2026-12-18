// Standalone Node.js receiver. Copy this file outside the app to build a device adapter.
import {createInterface} from "node:readline";
import {pathToFileURL} from "node:url";

export function receive(line, now = Date.now()) {
  try {
    const frame = JSON.parse(line);
    const remaining = frame.expires_at_ms - now;
    if (frame.version === 1 && typeof frame.simulated === "boolean"
      && Number.isSafeInteger(frame.expires_at_ms) && remaining > 0 && remaining <= 3000
      && ["green", "yellow", "red"].includes(frame.signal)) {
      return {signal: frame.signal, simulated: frame.simulated, remaining};
    }
  } catch {
    // Never echo an invalid frame.
  }
  return null;
}

// A live driver should reject simulated frames in receive() and also expire on
// the device, since the host cannot turn it off after power loss or a crash.
function display(frame) {
  if (!frame) return console.log("○ ○ ○  off");
  const lights = {green: "○ ○ ●", yellow: "○ ● ○", red: "● ○ ○"};
  console.log(lights[frame.signal], frame.signal, frame.simulated ? "(simulation)" : "(live)");
}

export async function preview(input = process.stdin, show = display) {
  const lines = createInterface({input, crlfDelay: Infinity, terminal: false});
  let expiry;
  let active = false;
  const off = () => {
    clearTimeout(expiry);
    if (active) show(null);
    active = false;
  };
  const stop = () => lines.close();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    show(null);
    for await (const line of lines) {
      const frame = receive(line);
      if (!frame) {
        off();
        continue;
      }
      clearTimeout(expiry);
      active = true;
      expiry = setTimeout(off, frame.remaining);
      show(frame);
    }
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    lines.close();
    off();
  }
}

if (import.meta.main ?? (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)) {
  await preview();
}
