import type { DaemonRuntime } from "./runtime.js";
import { eventPayloadError, isRecord } from "./adapters/payload.js";
import { isQuotaObservation, isToolGroupActionPayload, parseProjectsPageQuery } from "@coding-lights/shared";
import type { FastifyInstance } from "fastify";
import { eventConflictCode, isSupportedCurrentStateWatcherLease } from "./services.js";
import { resolveJumpTarget } from "./jump.js";
import { isSupportedMonitorHealthLane } from "./state-diagnostics.js";
import { taskKey } from "./state/store.js";
import { isInvocation } from "./state/delegated-models.js";
import type {
  ApiResponse,
  PostEventPayload,
  WsMessage,
} from "@coding-lights/shared";
import type { HealthResult } from "./services.js";
import {
  createTimeDerivedSnapshotMonitor,
  snapshotMessage,
  type TimeDerivedSnapshotMonitor,
  type UiSnapshot,
} from "./snapshot-monitor.js";

interface RegisterRoutesOptions {
  timeDerivedSnapshotIntervalMs?: number;
}

export const CURRENT_STATE_WATCHER_LEASE_HEADER =
  "x-coding-lights-watcher-lease";

export interface InitialStreamState {
  messages: WsMessage[];
  snapshot?: UiSnapshot;
}

type AddStreamClient = DaemonRuntime["websocket"]["addClient"];

export function attachStreamClient(
  socket: Parameters<AddStreamClient>[0],
  state: InitialStreamState,
  snapshotMonitor: TimeDerivedSnapshotMonitor,
  addClientImpl: AddStreamClient,
): boolean {
  let connected = false;
  let disconnectedBeforeAcceptance = false;
  const accepted = addClientImpl(socket, state.messages, () => {
    if (connected) snapshotMonitor.clientDisconnected();
    else disconnectedBeforeAcceptance = true;
  });
  if (!accepted) return false;

  snapshotMonitor.clientConnected(state.snapshot);
  connected = true;
  if (disconnectedBeforeAcceptance) snapshotMonitor.clientDisconnected();
  return true;
}

export function initialStreamState(
  snapshot: UiSnapshot | undefined,
  healthResult: ApiResponse<HealthResult>,
): InitialStreamState {
  const healthy = snapshot
    && healthResult.ok
    && (healthResult.data?.status === "running" || snapshot.monitoring_incomplete)
    && healthResult.data?.state_store === "memory";
  if (!healthy) {
    return {
      messages: [{ type: "health_updated", status: "degraded", state_store: "memory" }],
    };
  }

  return {
    snapshot,
    messages: [
      snapshotMessage(snapshot),
      { type: "health_updated", status: snapshot.monitoring_incomplete ? "degraded" : "running", state_store: "memory" },
    ],
  };
}

export async function registerRoutes(
  fastify: FastifyInstance,
  runtime: DaemonRuntime,
  options: RegisterRoutesOptions = {},
) {
  const { state, monitorHealth, platformQuotas, transport, processEvent, getProjects,
    getProject, getDesktopSnapshot, getActivitySummary, getHealth, getGlobalColor,
    ackAgentGroupRecovery, dismissAgentGroup, isJumpTargetCurrent } = runtime;
  const { addClient, broadcast } = runtime.websocket;
  const invocations = state.delegations.models;
  let workerCheck: NodeJS.Timeout | undefined;
  let sleepCheck: NodeJS.Timeout | undefined;
  const snapshotMonitor = createTimeDerivedSnapshotMonitor({
    readSnapshot: getDesktopSnapshot,
    intervalMs: options.timeDerivedSnapshotIntervalMs,
    publish: message => broadcast(message),
    onError(error) {
      fastify.log.error(error, "time-derived snapshot refresh failed");
    },
  });
  // Advance monitorHealth's wall-clock watermark while awake so sleep/wake gaps
  // are detected synchronously on the very first post-wake read without flashing red.
  if (options.timeDerivedSnapshotIntervalMs !== 0) {
    sleepCheck = setInterval(() => {
      monitorHealth.observeClock(Date.now());
    }, 15_000);
    sleepCheck.unref();
  }
  fastify.addHook("onClose", async () => {
    snapshotMonitor.stop();
    clearInterval(workerCheck);
    clearInterval(sleepCheck);
  });

  fastify.head<{ Params: { platform: string } }>("/quota/:platform", async (request, reply) => {
    const allowed = request.headers.origin === undefined
      && platformQuotas.canProbeStatusLineQuota(request.params.platform);
    return reply.code(allowed ? 204 : 403).send();
  });

  fastify.post("/quota", async (request, reply) => {
    if (request.headers.origin !== undefined || !isQuotaObservation(request.body)) {
      return reply.code(400).send({ ok: false, error: "Invalid platform quota observation" });
    }
    const changed = platformQuotas.observe(request.body);
    if (changed) publishDesktopSnapshot();
    return { ok: true, data: { state_changed: changed } };
  });

  // Signal zero is a liveness probe. A lost Stop after a CLI crash must not
  // leave a model badge on the parent. Only poll while there are workers.
  function workerExists(pid: number) {
    try { process.kill(pid, 0); return true; }
    catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
  }

  fastify.post("/delegation", async (request, reply) => {
    if (request.headers.origin !== undefined || !isInvocation(request.body)) {
      return reply.code(400).send({ ok: false, error: "Invalid model observation" });
    }
    const event = request.body;
    const changed = (event.finished || workerExists(Number(event.worker.split(":")[0]))) && invocations.observe(event);
    if (changed) publishDesktopSnapshot();
    if (!workerCheck && invocations.size) {
      workerCheck = setInterval(() => {
        if (invocations.prune(workerExists)) publishDesktopSnapshot();
        if (!invocations.size) {
          clearInterval(workerCheck);
          workerCheck = undefined;
        }
      }, 1000);
      workerCheck.unref();
    }
    return {ok: true, data: {state_changed: changed}};
  });

  function publishDesktopSnapshot(snapshot: UiSnapshot = getDesktopSnapshot(), completedProjectId?: string) {
    snapshotMonitor.refresh(snapshot);
    if (completedProjectId === undefined) return;
    const project = snapshot.projects.find(item => item.project_id === completedProjectId);
    if (project) {
      broadcast({type: "project_status_updated", project: {
        project_id: project.project_id, project_name: project.project_name, color: project.current_color,
        status: project.current_status, completed: true,
      }}, true);
    }
  }

  fastify.post("/monitor-health", async (request, reply) => {
    if (request.headers.origin !== undefined) {
      return reply.code(403).send({ ok: false, error: "Monitor health updates require a no-Origin client" });
    }
    const body = request.body;
    if (
      !isRecord(body)
      || Object.keys(body).length !== 2
      || !isSupportedMonitorHealthLane(body.lane)
      || typeof body.healthy !== "boolean"
    ) {
      return reply.code(400).send({ ok: false, error: "Invalid monitor health report" });
    }
    const changed = monitorHealth.observe(body.lane, body.healthy);
    if (changed) publishDesktopSnapshot();
    return {
      ok: true,
      data: {
        state_changed: changed,
        degraded_lanes: monitorHealth.degradedNames(),
      },
    };
  });

  fastify.post("/agent-group-action", async (request, reply) => {
    if (!isToolGroupActionPayload(request.body)) {
      return reply.code(400).send({ ok: false, error: "Invalid agent group action" });
    }
    const result = request.body.action === "dismiss"
      ? dismissAgentGroup(request.body.agent)
      : ackAgentGroupRecovery(request.body.agent);
    if (result.stateChanged) publishDesktopSnapshot();
    return { ok: true, data: { state_changed: result.stateChanged } };
  });

  fastify.post("/event", async (request, reply) => {
    const delivery = transport.prepareEvent(request.headers);
    if (!delivery.ok) return reply.code(delivery.status).send({ ok: false, error: delivery.error });
    const payloadError = eventPayloadError(request.body);
    if (payloadError) return reply.code(400).send({ ok: false, error: payloadError });
    const payload = request.body as PostEventPayload;
    const validation = delivery.validate(payload);
    if (!validation.ok) return reply.code(validation.status).send({ ok: false, error: validation.error });
    const result = processEvent(payload, publishDesktopSnapshot);
    if (!result.ok) {
      return reply
        .code(eventConflictCode(result.error) ? 409 : 500)
        .send(result);
    }
    delivery.commit();
    return reply.send(result);
  });

  fastify.get("/projects", async (request, reply) => {
    const watcherLease = request.headers[CURRENT_STATE_WATCHER_LEASE_HEADER];
    const probe = transport.prepareProjects(request, watcherLease !== undefined);
    if (!probe.ok) return reply.code(probe.status).send({ ok: false, error: probe.error });
    if (watcherLease !== undefined && request.headers.origin !== undefined) {
      return reply.code(403).send({
        ok: false,
        error: "Current-state watcher leases require a no-Origin client",
      });
    }
    if (
      watcherLease !== undefined
      && !isSupportedCurrentStateWatcherLease(watcherLease)
    ) {
      return reply.code(400).send({
        ok: false,
        error: "Unsupported current-state watcher lease",
      });
    }
    const query = request.url.includes("?") ? request.url.slice(request.url.indexOf("?") + 1) : undefined;
    const reconcileRead = query === "renew=0" && request.headers.origin === undefined;
    const page = query !== undefined && !reconcileRead ? parseProjectsPageQuery(query) : undefined;
    if (page === null || (page && watcherLease)) {
      return reply.code(400).send({ ok: false, error: "Invalid projects query" });
    }
    probe.commit();
    if (watcherLease || (request.headers.origin === undefined && !page)) {
      const result = getProjects({ watcherLease, renewWatcherLease: !reconcileRead });
      const snapshot = getDesktopSnapshot();
      return {
        ...result,
        global_color: snapshot.globalColor,
        monitoring_incomplete: snapshot.monitoring_incomplete,
        ...(snapshot.monitoring_reasons?.length ? { monitoring_reasons: snapshot.monitoring_reasons } : {}),
      };
    }
    const snapshot = getDesktopSnapshot();
    const cursor = page?.revision !== undefined && page.revision !== snapshot.revision ? 0 : page?.cursor ?? 0;
    const limit = page ? page.limit ?? 64 : snapshot.projects.length;
    const end = cursor + limit;
    return {
      ok: true, tools: snapshot.tools, data: snapshot.projects.slice(cursor, end), quotas: snapshot.quotas,
      tool_states: snapshot.toolStates, global_color: snapshot.globalColor,
      monitoring_incomplete: snapshot.monitoring_incomplete,
      ...(snapshot.monitoring_reasons?.length ? { monitoring_reasons: snapshot.monitoring_reasons } : {}),
      daemon_epoch: snapshot.daemon_epoch, revision: snapshot.revision,
      ...(end < snapshot.projects.length ? { next_cursor: end } : {}),
    };
  });

  fastify.get<{ Params: { project_id: string } }>("/projects/:project_id", async (request) => {
    return getProject(request.params.project_id);
  });

  fastify.get("/events", async (_request, reply) => {
    return reply.code(410).send({
      ok: false,
      error: "Event history is retired; use /projects for current state",
    });
  });

  fastify.get("/global-color", async () => {
    const color = getGlobalColor();
    return { ok: true, data: { color } };
  });

  fastify.post("/resolve-jump-target", async (request, reply) => {
    const body = request.body;
    if (!isRecord(body) || Object.keys(body).length !== 1 || typeof body.opaque_jump_handle !== "string"
      || !/^[0-9a-f]{64}$/u.test(body.opaque_jump_handle)) {
      return reply.code(400).send({ok: false, error: "Invalid jump handle"});
    }
    const handle = body.opaque_jump_handle;
    const stale = {ok: false, stale: true, error: "Jump target changed"};
    for (const project of getDesktopSnapshot().projects) {
      const task = project.tasks.find(row => row.opaque_jump_handle === handle);
      if (!task) continue;
      if (task.platform !== "macos") return {ok: false, error: "Native jump unavailable on this platform"};
      const current = state.get(taskKey(project.project_id, task.task_id, task.agent));
      if (current?.project_id !== project.project_id) return stale;
      const result = await resolveJumpTarget({
        agent: task.agent, projectName: project.project_name, projectId: project.project_id, taskId: task.task_id,
        cwd: task.cwd, clientSurface: task.client_surface, terminalTty: task.terminal_tty,
        desktopHostId: current.desktopHostId, sidebarProjectId: current.sidebarProjectId,
        conversationTitle: task.conversation?.title,
      }, handle, runtime.planner);
      return isJumpTargetCurrent(project.project_id, task.task_id, task.agent, handle)
        ? result : stale;
    }
    return stale;
  });

  fastify.get("/activity-summary", async () => getActivitySummary());

  fastify.get("/health", async () => {
    const health = getHealth();
    return {
      ...health,
      status: health.data?.status ?? "degraded",
    };
  });

  fastify.get("/stream", { websocket: true }, (socket) => {
    const state = initialStreamState(getDesktopSnapshot(), getHealth());
    attachStreamClient(socket, state, snapshotMonitor, addClient);
  });
}
