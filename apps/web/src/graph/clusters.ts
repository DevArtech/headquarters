import type { Task } from "@hq/protocol";

/** A cloud of related tasks: one topic, oldest task first. Where its tasks sit on the graph is up to plan.ts. */
export interface Cloud { id: string; name: string; tasks: Task[] }

export const cloudId = (topic: string) => topic.trim().toLowerCase();

/** Group tasks into clouds by topic, oldest first. */
export function buildClouds(tasks: Task[]): Cloud[] {
  const groups = new Map<string, Cloud>();
  for (const t of [...tasks].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))) {
    const name = t.topic?.trim() || "Unsorted";
    const id = cloudId(name);
    if (!groups.has(id)) groups.set(id, { id, name, tasks: [] });
    groups.get(id)!.tasks.push(t);
  }
  return [...groups.values()];
}
