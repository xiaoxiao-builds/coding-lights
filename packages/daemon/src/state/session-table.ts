export function taskKey(projectId: string, taskId: string, agent: string): string {
  return JSON.stringify(taskId === "unknown" ? [projectId, taskId, agent] : [taskId, agent]);
}

export interface HostIdentity {
  task_id: string;
  project_id: string;
  agent: string;
  platform?: string;
  cwd?: string;
  terminal_tty?: string;
  clientSurface?: "terminal" | "desktop" | "unknown";
  desktopHostId?: string;
  sidebarProjectId?: string;
  linkedProcessTaskId?: string;
  visibility?: "visible" | "hidden" | "requires_open_tool";
  opensTool?: boolean;
  observedAtMs: number;
}

export interface SessionRecord extends HostIdentity {
  sessionGeneration: string;
  canParent: boolean;
  presentationHost?: string;
  dormantSinceMs?: number;
}

export interface ProcessFence {
  sessionTaskId: string;
  projectId: string;
  projectName: string;
  cwd: string;
  terminalTty: string;
  platform: string;
  observedAtMs: number;
  switchCapacityReached?: boolean;
}

export type RetiredOwner = Pick<ProcessFence, "sessionTaskId" | "terminalTty" | "platform" | "observedAtMs">;

export class SessionTable extends Map<string, SessionRecord> {
  // Fences outlive a retired session while its physical process can still emit late events.
  readonly processFences = new Map<string, ProcessFence>();
  readonly retiredOwners = new Map<string, RetiredOwner[]>();

  acceptsProcessKey(key: string): boolean {
    if (this.processFences.has(key) || this.retiredOwners.has(key)) return true;
    return new Set([...this.processFences.keys(), ...this.retiredOwners.keys()]).size < 256;
  }

  rejectsOwner(processKey: string, sessionId: string): boolean {
    const retired = this.retiredOwners.get(processKey) ?? [];
    return retired.length >= 64 || retired.some(row => row.sessionTaskId === sessionId);
  }

  switchLimitReached(processKey: string, sessionId: string): boolean {
    const retired = this.retiredOwners.get(processKey) ?? [];
    return retired.length >= 64 && !retired.some(row => row.sessionTaskId === sessionId);
  }

  retireOwner(processKey: string, sessionTaskId: string): boolean {
    const fence = this.processFences.get(processKey);
    if (!fence || this.rejectsOwner(processKey, sessionTaskId)) return false;
    const observedAtMs = Date.now();
    const retired = this.retiredOwners.get(processKey) ?? [];
    this.retiredOwners.set(processKey, [
      ...retired.map(row => ({...row, observedAtMs})),
      {sessionTaskId, terminalTty: fence.terminalTty, platform: fence.platform, observedAtMs},
    ]);
    return true;
  }
}
