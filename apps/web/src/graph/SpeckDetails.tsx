import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { runWords, type RunGroup, type RunKind } from "@hq/protocol";
import { useStore } from "../store";
import { fetchRunGroups } from "./run-memory-client";

/**
 * What a run memory speck stands for, opened by clicking it in the 3D graph: the list behind it (files, commands' first
 * lines, URLs, the error, the result's first lines), each line opening the task's inspector at the event it came from.
 * Styled as the usage popup is (and the usage hook leaves clicks inside .usage-pop alone).
 */
export function SpeckDetails({ taskId, kind, x, y, onClose }: { taskId: string; kind: RunKind; x: number; y: number; onClose(): void }) {
  const title = useStore((s) => s.state?.tasks.find((t) => t.id === taskId)?.title ?? taskId);
  const events = useStore((s) => s.state?.tasks.find((t) => t.id === taskId)?.eventCount);
  const select = useStore((s) => s.select);
  const inspectEvent = useStore((s) => s.inspectEvent);
  const [group, setGroup] = useState<RunGroup | null | "failed">(null);
  useEffect(() => {
    let live = true;
    fetchRunGroups(taskId)
      .then((gs) => live && setGroup(gs.find((g) => g.kind === kind) ?? "failed"))
      .catch(() => live && setGroup("failed"));
    return () => void (live = false);
  }, [taskId, kind, events]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  const style = { left: Math.max(170, Math.min(window.innerWidth - 170, x)), bottom: Math.max(12, window.innerHeight - y + 14), maxHeight: "46vh", overflow: "auto" } as const;
  const g = group === "failed" ? null : group;
  return createPortal(
    <div className="usage-pop speck-pop" style={style} role="dialog" aria-label="Run memory" onClick={(e) => e.stopPropagation()}>
      <div className="usage-pop-h">
        <b>{g ? runWords(g.kind, g.count) : runWords(kind, 0).replace(/^0 /, "")}</b>
        <button className="close" style={{ position: "static", fontSize: 14, lineHeight: 1 }} aria-label="Close" onClick={onClose}>×</button>
      </div>
      <small>{title.length > 60 ? title.slice(0, 59) + "…" : title}</small>
      {group === null && <small>loading…</small>}
      {group === "failed" && <small>Couldn't load this run's memory.</small>}
      {g && (
        <div className="speck-lines" style={{ display: "flex", flexDirection: "column", gap: 2 }}>
          {g.items.map((it, i) => (
            <div
              key={i}
              className="speck-line"
              role="button"
              title={it.task ? "Open that task" : "Show it in the task's run"}
              style={{ cursor: "pointer", font: "11px var(--mono, monospace)", padding: "3px 4px", wordBreak: "break-all", borderLeft: "2px solid var(--line, rgba(99,179,237,.2))" }}
              onClick={() => {
                if (it.task) select({ kind: "task", id: it.task });
                else if (it.ts !== undefined) inspectEvent(taskId, it.ts);
                else select({ kind: "task", id: taskId });
                onClose();
              }}
            >
              {it.label}
            </div>
          ))}
          {g.count > g.items.length && <small>and {g.count - g.items.length} more</small>}
        </div>
      )}
      <a href="#" onClick={(e) => (e.preventDefault(), select({ kind: "task", id: taskId }), onClose())}>Open the task</a>
    </div>,
    document.body,
  );
}
