import { spawn } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { access, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { runEnhancer } from "../shared/enhancer-contract.mjs";

const QUOTA_PROBE_INTERVAL_MS = 15 * 60_000;
export async function resolveAntigravityCliExecutable(candidates) {
  const uid = process.getuid();
  for (const candidate of candidates) {
    try {
      const binary = await realpath(candidate);
      const file = await stat(binary);
      if (!file.isFile() || (file.uid !== uid && file.uid !== 0) || (file.mode & 0o022) !== 0) continue;
      await access(binary, fsConstants.X_OK);
      return binary;
    } catch { /* Try the next installation location. */ }
  }
}

const QUOTA_PROBE_DWELL_MS = 10_000;
const QUOTA_PROBE_KILL_GRACE_MS = 2_000;

export async function probeInstalledCliQuota({ homeDir, signal }, {
  resolveExecutable = resolveAntigravityCliExecutable,
  spawnProcess = spawn,
  killProcessGroup = (pid, sig) => process.kill(-pid, sig),
  dwellMs = QUOTA_PROBE_DWELL_MS,
  killGraceMs = QUOTA_PROBE_KILL_GRACE_MS,
} = {}) {
  const binary = await resolveExecutable([
    path.posix.join("/opt", "homebrew/bin/agy"), path.posix.join("/usr", "local/bin/agy"),
    path.join(homeDir, ".local/bin/agy"),
  ]);
  if (!binary || signal.aborted) return;
  await new Promise(resolve => {
    const child = spawnProcess(
      "/usr/bin/script",
      ["-q", "/dev/null", "/bin/sh", "-c", 'printf "__PGID__:%s\\n" "$$"; exec "$1"', "sh", binary],
      {
        cwd: "/",
        env: { HOME: homeDir, PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LC_ALL: "C", TERM: "xterm-256color" },
        stdio: ["ignore", "pipe", "ignore"],
        detached: true,
      },
    );
    let finished = false;
    let killTimer;
    let ptyPgid;
    let pendingSignal;
    let stdoutBuffer = "";
    const killGroup = (pgid, sig) => {
      if (typeof pgid === "number" && pgid > 0) {
        try { killProcessGroup(pgid, sig); return true; } catch { return false; }
      }
      return false;
    };
    const stopTarget = sig => {
      if (ptyPgid) {
        killGroup(ptyPgid, sig);
        if (sig === "SIGKILL") {
          if (!killGroup(child.pid, sig)) {
            try { child.kill?.(sig); } catch { /* Process already exited. */ }
          }
        }
        return;
      }
      if (!killGroup(child.pid, sig)) {
        try { child.kill?.(sig); } catch { /* Process already exited. */ }
      }
    };
    const terminate = sig => {
      if (finished) return;
      if (pendingSignal !== "SIGKILL") pendingSignal = sig;
      stopTarget(sig);
      if (sig !== "SIGKILL" && !killTimer) {
        killTimer = setTimeout(() => {
          pendingSignal = "SIGKILL";
          stopTarget("SIGKILL");
        }, killGraceMs);
        killTimer.unref?.();
      }
    };
    child.stdout?.on("data", chunk => {
      if (ptyPgid || stdoutBuffer.length >= 256) return;
      stdoutBuffer += String(chunk);
      const match = stdoutBuffer.match(/__PGID__:(\d+)\r?\n/u);
      if (match) {
        const parsed = Number(match[1]);
        if (Number.isSafeInteger(parsed) && parsed > 0) {
          ptyPgid = parsed;
          if (pendingSignal) killGroup(ptyPgid, pendingSignal);
        }
        child.stdout?.resume?.();
      } else if (stdoutBuffer.length >= 256) {
        child.stdout?.resume?.();
      }
    });
    const onAbort = () => terminate("SIGKILL");
    const dwellTimer = setTimeout(() => terminate("SIGTERM"), dwellMs);
    dwellTimer.unref?.();
    const cleanup = () => {
      if (finished) return;
      finished = true;
      clearTimeout(dwellTimer);
      clearTimeout(killTimer);
      signal.removeEventListener("abort", onAbort);
      if (ptyPgid) killGroup(ptyPgid, "SIGKILL");
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
    child.once("error", cleanup);
    child.once("close", cleanup);
    if (signal.aborted) onAbort();
  });
}

export function createAntigravityQuotaProbeEnhancer({ probe = probeInstalledCliQuota, now = () => performance.now(), onSourceHealth } = {}) {
  let inFlight;
  let lastAttempt;
  let firstObservation;
  return {
    refresh({ enabled, quotas, homeDir, signal }) {
      if (!enabled || signal.aborted || !probe || inFlight) return;
      const hasQuota = quotas?.some(quota => quota?.platform === "antigravity" && quota.windows?.length);
      const time = now();
      if (hasQuota) firstObservation ??= time;
      if (time - (lastAttempt ?? (hasQuota ? firstObservation : -Infinity)) < QUOTA_PROBE_INTERVAL_MS) return;
      lastAttempt = time;
      inFlight = runEnhancer("antigravity.quota", () => probe({ homeDir, signal }), onSourceHealth)
        .finally(() => { inFlight = undefined; });
    },
    settled() { return inFlight; },
  };
}
