import {
  decodeDesktopProjectsResponse,
  findToolDescriptor,
  listToolDescriptors,
  type DesktopProjectsResponse,
  type MonitoringReason,
  type Project,
  type ToolDescriptor,
  type WsMessage,
} from "@coding-lights/shared";
import { t } from "./language.ts";

export type ProjectsHealthResult = { connected: false } | { connected: true; snapshot: DesktopProjectsResponse };

export interface DaemonTransportAuthority {
  beginRest(): number;
  webSocketOpened(): void;
  webSocketHealthUpdated(): void;
  webSocketClosed(): void;
  shouldApplyRest(generation: number): boolean;
  reset(): void;
}

export async function readDesktopProjects(
  fetchPage: (path: string, init: RequestInit) => Promise<Response>,
  signal?: AbortSignal,
): Promise<ProjectsHealthResult> {
  const limit = 64;
  let cursor = 0;
  let previous: DesktopProjectsResponse | undefined;
  let projects: Project[] = [];
  // Includes restarts so a constantly changing daemon cannot keep one read alive forever.
  for (let pages = 0; pages < 64; pages++) {
    signal?.throwIfAborted();
    const revision = previous ? `&revision=${previous.revision}` : "";
    const res = await fetchPage(`/projects?cursor=${cursor}&limit=${limit}${revision}`, { signal });
    if (!res.ok) return { connected: false };
    const page = decodeDesktopProjectsResponse(await res.json());
    if (!page || page.data.length > limit) return { connected: false };
    if (previous && previous.daemon_epoch !== page.daemon_epoch) {
      // A restarted daemon can have the same numeric revision and serve a nonzero offset.
      projects = [];
      cursor = 0;
      previous = undefined;
      continue;
    }
    if (previous && previous.revision !== page.revision) {
      // Expired revisions return the new first page in this response.
      if (page.revision < previous.revision) return { connected: false };
      projects = [];
      cursor = 0;
    }
    projects.push(...page.data);
    if (page.next_cursor === undefined) {
      signal?.throwIfAborted();
      return { connected: true, snapshot: { ...page, data: projects } };
    }
    if (page.data.length === 0 || page.next_cursor !== cursor + page.data.length) return { connected: false };
    previous = page;
    cursor = page.next_cursor;
  }
  return { connected: false };
}

export function classifyWebSocketHealthMessage(message: WsMessage): boolean | undefined {
  return message.type === "health_updated" ? message.status === "running" : undefined;
}

export function monitoringIncompleteNotice(
  reasons?: readonly MonitoringReason[],
  tools: readonly ToolDescriptor[] = listToolDescriptors(),
): string {
  if (!reasons || reasons.length === 0) {
    return t(
      "部分监测暂不可用或会话已达上限，请直接检查原工具，关闭闲置会话或等待恢复同步。",
      "Monitoring is incomplete or session limit reached. Check your original tools and close unused sessions while syncing recovers.",
    );
  }
  const hasCapacity = reasons.includes("capacity");
  const degraded = reasons
    .filter((reason) => reason !== "capacity")
    .map((reason) => reason === "monitor"
      ? t("后台采集服务", "Background collector")
      : (findToolDescriptor(reason, tools)?.display_name ?? reason));
  if (hasCapacity && degraded.length === 0) {
    return t(
      "部分会话曾因达到安全上限未能同步，请关闭闲置会话或等待恢复同步。",
      "Some sessions were skipped after hitting the safety limit. Close unused sessions while syncing recovers.",
    );
  }
  const label = degraded.join(" / ");
  if (hasCapacity) {
    return t(
      `${label} 监测暂时异常，且部分会话曾达上限，请直接检查原工具或关闭闲置会话。`,
      `${label} monitoring is degraded and the session safety limit was reached. Check your tools and close unused sessions.`,
    );
  }
  return t(
    `${label} 监测暂时异常，请直接检查原工具或等待自动恢复。`,
    `${label} monitoring is temporarily degraded. Check the original tool while syncing recovers.`,
  );
}

export function createDaemonTransportAuthority(): DaemonTransportAuthority {
  let generation = 0;
  let webSocketAuthoritative = false;
  const invalidateRest = () => {
    generation += 1;
  };

  return {
    beginRest() {
      return generation;
    },
    webSocketOpened() {
      webSocketAuthoritative = true;
      invalidateRest();
    },
    webSocketHealthUpdated() {
      webSocketAuthoritative = true;
      invalidateRest();
    },
    webSocketClosed() {
      webSocketAuthoritative = false;
      invalidateRest();
    },
    shouldApplyRest(restGeneration) {
      return !webSocketAuthoritative && restGeneration === generation;
    },
    reset() {
      webSocketAuthoritative = false;
      invalidateRest();
    },
  };
}
