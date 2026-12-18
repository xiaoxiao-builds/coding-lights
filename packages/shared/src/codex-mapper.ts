import type { SignalColor } from "./types.js";

export function mapCodexStatus(input: string): {
  status: string;
  color: SignalColor;
} {
  const text = input.toLowerCase();
  if (text === "quota_limited" || text === "quota-limit" || text === "quota limited") {
    return { status: "quota_limited", color: "yellow" };
  }
  if (text === "quota_blocked") {
    return { status: "quota_blocked", color: "red" };
  }
  if (text === "rate_limited" || text === "rate-limit" || text === "rate limited") {
    return { status: "rate_limited", color: "yellow" };
  }
  if (text === "adapter_failed" || text === "adapter-failed") {
    return { status: "adapter_failed", color: "red" };
  }
  if (text === "connection_failed" || text === "connection-failed") {
    return { status: "connection_failed", color: "red" };
  }
  if (text === "inactive" || text === "unloaded" || text === "not_loaded") {
    return { status: "inactive", color: "green" };
  }

  if (
    text === "confirmed" ||
    text === "completion_confirmed" ||
    text === "acknowledged" ||
    text.includes("已确认")
  ) {
    return { status: "confirmed", color: "green" };
  }

  if (
    text === "waiting_confirm" ||
    text === "completed" ||
    text === "done" ||
    text === "success" ||
    text.includes("task complete") ||
    text.includes("任务完成")
  ) {
    return { status: "waiting_confirm", color: "yellow" };
  }

  if (text === "idle" || text === "recent" || text.includes("idle") || text.includes("ready")) {
    return { status: "idle", color: "green" };
  }

  if (text === "waiting_input" || text.includes("waiting for input") || text.includes("等待输入")) {
    return { status: "waiting_input", color: "yellow" };
  }

  if (text === "waiting_approval") {
    return { status: "waiting_approval", color: "yellow" };
  }

  if (
    text.includes("approval") ||
    text.includes("approve") ||
    text.includes("confirm") ||
    text.includes("needs your") ||
    text.includes("permission")
  ) {
    return { status: "waiting_approval", color: "yellow" };
  }

  if (
    text.includes("failed") ||
    text.includes("error") ||
    text.includes("blocked") ||
    text.includes("test failed") ||
    text.includes("build failed")
  ) {
    return { status: "failed", color: "red" };
  }

  return { status: "running", color: "green" };
}
