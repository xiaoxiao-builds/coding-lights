import { t } from "./language.ts";
import type { NativeJumpResult, Project, ResolvedJumpTarget, Task } from "@coding-lights/shared";
import { hasCompetingTerminalTask, completionJumpCanAcknowledgeTask, selectRefreshedJumpTask } from "@coding-lights/shared";
import type { ProjectsHealthResult } from "./daemon-health";
import {
  jumpFailureText, jumpSuccessText,
} from "./jump-acknowledgement.ts";

interface SessionActions {
  windowRole: string;
  projects(): readonly Project[];
  jumpInFlightRef: { current: boolean };
  setJumpNotice: (notice: string) => void;
  daemonFetch: (path: string, init: RequestInit) => Promise<Response>;
  readDesktopProjects: (request: SessionActions["daemonFetch"]) => Promise<ProjectsHealthResult>;
  invoke: (command: "perform_jump", args: { target: ResolvedJumpTarget }) => Promise<NativeJumpResult>;
  acknowledgeViewedTask: (project: Pick<Project, "project_id" | "project_name" | "repo_path">, task: Task) => Promise<void>;
  fetchProjects: () => Promise<void>;
}

export async function openSession(project: Project, selectedTask: Task | undefined, {
  windowRole, projects, jumpInFlightRef, setJumpNotice, daemonFetch, readDesktopProjects, invoke, acknowledgeViewedTask, fetchProjects,
}: SessionActions) {
  if (windowRole === "browser") {
    setJumpNotice(t("浏览器预览不控制桌面对话", "Preview can’t open desktop sessions"));
    return;
  }
  if (jumpInFlightRef.current) {
    setJumpNotice(t("正在打开对应桌面对话", "Opening session…"));
    return;
  }
  const task = selectedTask ?? project.tasks.find((item) => item.current_color !== "green") ?? project.tasks[0];
  const targetProject = task?.project_id && task.project_id !== project.project_id
    ? { ...project, project_id: task.project_id, repo_path: task.cwd, tasks: [task] } : project;
  if (!task?.opaque_jump_handle) {
    setJumpNotice(t("未找到可聚焦会话", "Session unavailable"));
    return;
  }
  jumpInFlightRef.current = true;
  setJumpNotice(t("正在打开对应桌面对话", "Opening session…"));
  try {
    const resolveJump = async (handle: string) => {
      const res = await daemonFetch("/resolve-jump-target", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ opaque_jump_handle: handle }),
      });
      return await res.json() as { ok: boolean; stale?: boolean; data?: ResolvedJumpTarget };
    };
    let activeTask = task;
    let refreshedProjects: readonly Project[] = [];
    let activeProject: Pick<Project, "project_id" | "project_name" | "repo_path"> = targetProject;
    let resolution = await resolveJump(task.opaque_jump_handle);
    if (!resolution.ok && resolution.stale) {
      const latest = await readDesktopProjects(daemonFetch);
      refreshedProjects = latest.connected ? latest.snapshot.data : [];
      const match = selectRefreshedJumpTask(task, refreshedProjects);
      if (match) {
        activeTask = match.task;
        activeProject = match.project;
        resolution = await resolveJump(activeTask.opaque_jump_handle);
      }
    }
    const plan = resolution.data;
    if (!resolution.ok || !plan || plan.handle !== activeTask.opaque_jump_handle) {
      setJumpNotice(t("未找到可聚焦会话，提醒会保留", "Session unavailable. Alert kept."));
      return;
    }
    const result = await invoke("perform_jump", { target: plan });
    if (result.handle !== plan.handle) {
      setJumpNotice(t("会话已变化，提醒会保留", "Session changed. Alert kept."));
      return;
    }
    const successNotice = jumpSuccessText(plan, result);
    setJumpNotice(successNotice);
    const confirmsClickedCompletion = Boolean(selectedTask)
      && completionJumpCanAcknowledgeTask(task, activeTask, plan, result)
      && (plan.kind !== "terminal_tty" || (
        !hasCompetingTerminalTask(refreshedProjects, activeTask)
        && !hasCompetingTerminalTask(projects(), activeTask)
      ));
    if (confirmsClickedCompletion) {
      try {
        await acknowledgeViewedTask(activeProject, activeTask);
        await fetchProjects();
        setJumpNotice(t(`${successNotice}，已确认这条完成提醒`, `${successNotice} · Marked as seen`));
      } catch {
        try {
          await fetchProjects();
          setJumpNotice(t(`${successNotice}，未能确认已读，请检查最新状态`, `${successNotice} · Check read status`));
        } catch {
          setJumpNotice(t(`${successNotice}，状态稍后刷新`, `${successNotice} · Sync pending`));
        }
      }
    } else if (activeTask !== task) {
      void fetchProjects();
    }
  } catch (error) {
    setJumpNotice(jumpFailureText(error));
  } finally {
    jumpInFlightRef.current = false;
  }
}
