import path from "node:path";
import { fileURLToPath } from "node:url";
import { runMacosMonitorSupervisorCli } from "../../src/macos/monitor-supervisor.mjs";

// Drive the real four lanes and authenticated transport from two known OS
// observations. All runtime paths and the synthetic HOME come from the owner.
export function runFixtureMonitor() {
  const project = path.join(process.env.HOME, "projects", "sample");
  return runMacosMonitorSupervisorCli({
    runtimeRoot: fileURLToPath(new URL("../../../../", import.meta.url)),
    execFileImpl(command, args, options, done) {
      if (command === "/bin/ps") {
        done(null, "220 1 Sun Nov 1 05:30:00 2026 S+ ttys001 /synthetic/bin/claude", "");
      } else if (command === "/usr/sbin/lsof") {
        done(null, Buffer.from("p220\0\nfcwd\0n" + project + "\0\n"), Buffer.alloc(0));
      } else {
        done(new Error("unexpected synthetic process probe"));
      }
    },
  });
}
