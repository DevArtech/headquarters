import { useEffect, useRef, useState } from "react";
import { parentIdsOf, type RunGroup, type Snapshot } from "@hq/protocol";
import { onTaskEvent } from "../store";
import type { RunMemory } from "./space";

/**
 * Every task's run memory counts, from HQ (GET /api/run-memory, the signed-in page only). This module is in a lazy
 * chunk shared by the 3D graph and VR, so nothing is fetched unless one of them is on. A task is asked about again when its event count,
 * latest event or sub-tasks change, or a live event for it arrives; asks are batched, a little after the last change.
 */
const WAIT_MS = 600;
const PER_ASK = 120;

export function useRunMemory(state: Snapshot | null): RunMemory {
  const [memory, setMemory] = useState<RunMemory>({});
  const seen = useRef(new Map<string, string>());
  const dirty = useRef(new Set<string>());
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const alive = useRef(true);
  const flush = async () => {
    timer.current = null;
    const ids = [...dirty.current];
    dirty.current.clear();
    for (let i = 0; i < ids.length; i += PER_ASK) {
      const chunk = ids.slice(i, i + PER_ASK);
      try {
        const r = await fetch(`/api/run-memory?ids=${chunk.map(encodeURIComponent).join(",")}`);
        if (!r.ok) throw new Error(r.statusText);
        const { memory: got } = (await r.json()) as { memory: RunMemory };
        if (alive.current) setMemory((m) => ({ ...m, ...got }));
      } catch {
        for (const id of chunk) seen.current.delete(id); // try these again with the next change
      }
    }
  };
  const later = () => {
    if (!timer.current) timer.current = setTimeout(() => void flush(), WAIT_MS);
  };
  useEffect(() => {
    if (!state) return;
    const kids = new Map<string, number>();
    for (const t of state.tasks) for (const p of parentIdsOf(t)) kids.set(p, (kids.get(p) ?? 0) + 1);
    for (const t of state.tasks) {
      const key = `${t.eventCount ?? t.events.length}:${t.events.at(-1)?.ts ?? 0}:${kids.get(t.id) ?? 0}`;
      if (seen.current.get(t.id) === key) continue;
      seen.current.set(t.id, key);
      dirty.current.add(t.id);
    }
    if (dirty.current.size) later();
  }, [state]);
  useEffect(() => {
    alive.current = true;
    const off = onTaskEvent((id) => (dirty.current.add(id), later()));
    return () => {
      alive.current = false;
      off();
      if (timer.current) clearTimeout(timer.current);
      timer.current = null;
      // ask about everything again on the next mount (React mounts twice in development, cutting the first ask short)
      seen.current.clear();
    };
  }, []);
  return memory;
}

/** One task's run memory with the lines behind each speck, when one is clicked. */
export async function fetchRunGroups(taskId: string): Promise<RunGroup[]> {
  const r = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/run-memory`);
  if (!r.ok) throw new Error(r.status === 403 ? "only from the signed-in page" : r.statusText);
  return ((await r.json()) as { groups: RunGroup[] }).groups;
}
