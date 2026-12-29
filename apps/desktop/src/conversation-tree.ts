import type { DesktopTask } from "./generated/protocol.ts";

export interface ConversationNode {
  key: string;
  task?: DesktopTask;
  title?: string;
  children: ConversationNode[];
}

function conversationId(task: DesktopTask): string | undefined {
  return !task.terminal_tty ? task.conversation?.id : undefined;
}

export function conversationTitle(task: DesktopTask): string | undefined {
  return conversationId(task) ? task.conversation?.title : undefined;
}

/** One display tree for all providers; original task identities remain authoritative. */
export function arrangeConversations<P extends { project_id: string; tasks: DesktopTask[] }>(
  projects: readonly P[],
): Array<P & { conversation_roots?: ConversationNode[] }> {
  const tasks = projects.flatMap(project => project.tasks);
  if (tasks.length > 256 || !tasks.some(task => task.conversation)) return [...projects];
  const keyFor = (task: DesktopTask, id: string) => JSON.stringify([task.agent, id]);
  const identities = new Map<string, DesktopTask[]>();
  for (const task of tasks) {
    const id = conversationId(task);
    if (id) {
      const key = keyFor(task, id);
      identities.set(key, [...(identities.get(key) ?? []), task]);
    }
  }
  const owner = new Map(tasks.map(task => [task, projects.find(project => project.tasks.includes(task))!]));
  const nodes = new Map(tasks.map(task => [task, {
    key: JSON.stringify([task.agent, task.project_id, task.task_id]), task,
    title: conversationTitle(task), children: [],
  } as ConversationNode]));
  const roots = new Map<P, ConversationNode[]>(projects.map(project => [project, []]));
  const virtual = new Map<string, ConversationNode>();
  const validLineage = (task: DesktopTask): boolean => {
    const visited = new Set<string>();
    let current: DesktopTask | undefined = task;
    for (let depth = 0; current; depth += 1) {
      const id = conversationId(current);
      if (!id || depth >= 8) return false;
      const key = keyFor(current, id);
      if (visited.has(key) || identities.get(key)?.length !== 1) return false;
      visited.add(key);
      const parentId = current.conversation?.parent_id;
      if (!parentId) return true;
      if (!current.conversation?.relation) return false;
      const parents = identities.get(keyFor(current, parentId));
      if (!parents) return true;
      if (parents.length !== 1) return false;
      current = parents[0];
    }
    return false;
  };
  for (const task of tasks) {
    const node = nodes.get(task)!;
    const parentId = task.conversation?.parent_id;
    if (parentId && validLineage(task)) {
      const parent = identities.get(keyFor(task, parentId))?.[0];
      if (parent) {
        nodes.get(parent)!.children.push(node);
        continue;
      }
      const project = owner.get(task)!;
      const key = JSON.stringify([task.agent, project.project_id, parentId]);
      let header = virtual.get(key);
      if (!header) {
        header = {key, title: task.conversation?.parent_title, children: []};
        virtual.set(key, header);
        roots.get(project)!.push(header);
      }
      header.children.push(node);
      continue;
    }
    roots.get(owner.get(task)!)!.push(node);
  }
  const descend = (node: ConversationNode): DesktopTask[] => [
    ...(node.task ? [node.task] : []), ...node.children.flatMap(descend),
  ];
  const stableOrder = (a: ConversationNode, b: ConversationNode) => a.key.localeCompare(b.key);
  for (const node of [...nodes.values(), ...virtual.values()]) node.children.sort(stableOrder);
  return projects.flatMap(project => {
    const conversationRoots = roots.get(project)!.sort(stableOrder);
    if (!conversationRoots.length && project.tasks.length) return [];
    const projectedTasks = conversationRoots.flatMap(descend);
    const showTree = conversationRoots.some(node => node.title || node.children.length || node.task?.conversation);
    return [{...project, tasks: projectedTasks, ...(showTree ? {conversation_roots: conversationRoots} : {})}];
  });
}
