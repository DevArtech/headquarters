import type { ExpertView, Snapshot, Task } from "@hq/protocol";

/**
 * An Expert's colour and what it's doing, shared by both graphs. Each Expert gets a hue of its own, from its id, kept
 * out of the node kinds' blues and ambers (a soft spectrum from green through violet to pink), so an Expert reads as an
 * Expert by its orb and as itself by its hue.
 */
export function expertHue(id: string): number {
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 16777619);
  const k = (h >>> 0) / 4294967296;
  // 95..175 (greens) or 255..335 (violets and pinks): never the task blue, outpost amber or memory's error red
  return k < 0.5 ? 95 + k * 2 * 80 : 255 + (k - 0.5) * 2 * 80;
}
export const expertColour = (id: string, light = 64) => `hsl(${expertHue(id).toFixed(0)} 80% ${light}%)`;

export const LIVE = new Set<Task["status"]>(["queued", "running", "needs_input", "reconnecting"]);
/** The tasks dispatched with an Expert, newest first. */
export const tasksOf = (s: Pick<Snapshot, "tasks"> | null | undefined, id: string) => (s?.tasks ?? []).filter((t) => t.expert === id).sort((a, b) => b.createdAt - a.createdAt);
export const liveTasksOf = (s: Pick<Snapshot, "tasks"> | null | undefined, id: string) => tasksOf(s, id).filter((t) => LIVE.has(t.status));
/** The short line under an Expert's name: notes, sources, and the tasks using it now. */
export function expertLine(e: ExpertView, live: number) {
  const n = (k: number, w: string) => `${k} ${w}${k === 1 ? "" : "s"}`;
  return [n(e.notes, "note"), n(e.sources, "source"), live ? `${live} task${live === 1 ? "" : "s"} now` : e.state === "building" ? "building" : "idle"].join(" · ");
}
