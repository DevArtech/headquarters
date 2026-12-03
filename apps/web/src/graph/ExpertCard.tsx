import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { useStore } from "../store";
import { LIVE, expertColour, expertLine, tasksOf } from "./experts";

type Detail = { whenToUse: string[] };
const details = new Map<string, Promise<Detail | null>>();
/** The soul's "when to use me" lines, from HQ (GET /api/experts), asked once per page per Expert. */
function detailOf(id: string): Promise<Detail | null> {
  let p = details.get(id);
  if (!p) {
    p = fetch("/api/experts")
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(r.statusText))))
      .then((all: Array<{ id: string; whenToUse?: string[] }>) => {
        const e = all.find((x) => x.id === id);
        return e ? { whenToUse: e.whenToUse ?? [] } : null;
      })
      .catch(() => (details.delete(id), null));
    details.set(id, p);
  }
  return p;
}

/**
 * An Expert, read-only: its name, when to use it, its counts and its recent tasks (each opens that task). Opened by
 * clicking its orb, in either graph; styled as the usage and speck popups are, at the graph's right-hand side.
 */
export function ExpertCard({ id, onClose }: { id: string; onClose(): void }) {
  const expert = useStore((s) => s.state?.experts?.find((e) => e.id === id));
  const all = useStore((s) => s.state?.tasks);
  const tasks = useMemo(() => tasksOf({ tasks: all ?? [] }, id), [all, id]);
  const select = useStore((s) => s.select);
  const [detail, setDetail] = useState<Detail | null | "loading">("loading");
  useEffect(() => {
    let live = true;
    void detailOf(id).then((d) => live && setDetail(d));
    return () => void (live = false);
  }, [id]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  if (!expert) return null;
  const live = tasks.filter((t) => LIVE.has(t.status)).length;
  return createPortal(
    // beside the graph, not over the orb it's about (which the graph focuses as the card opens); a sheet on a phone
    <div className="usage-pop expert-pop" role="dialog" aria-label={`Expert ${expert.name}`} onClick={(e) => e.stopPropagation()}>
      <div className="usage-pop-h">
        <b style={{ color: expertColour(id, 72) }}>
          <i className="expert-dot" style={{ background: expertColour(id), boxShadow: `0 0 6px ${expertColour(id)}` }} />
          {expert.name}
        </b>
        <button className="close" style={{ position: "static", fontSize: 14, lineHeight: 1 }} aria-label="Close" onClick={onClose}>×</button>
      </div>
      <small>{expertLine(expert, live)}</small>
      {detail === "loading" && <small>loading…</small>}
      {detail && detail !== "loading" && detail.whenToUse.length > 0 && (
        <div style={{ display: "flex", flexDirection: "column", gap: 2, margin: "4px 0" }}>
          <small style={{ opacity: 0.7, letterSpacing: "0.12em", textTransform: "uppercase" }}>When to use</small>
          {detail.whenToUse.map((w, i) => (
            <div key={i} style={{ font: "11px var(--mono, monospace)", padding: "1px 4px", borderLeft: `2px solid ${expertColour(id, 50)}` }}>{w}</div>
          ))}
        </div>
      )}
      <small style={{ opacity: 0.7, letterSpacing: "0.12em", textTransform: "uppercase", marginTop: 4 }}>{tasks.length ? "Recent tasks" : "No tasks yet"}</small>
      {tasks.slice(0, 6).map((t) => (
        <div
          key={t.id}
          role="button"
          className="speck-line"
          title="Open that task"
          style={{ cursor: "pointer", font: "11px var(--mono, monospace)", padding: "3px 4px", display: "flex", gap: 8, justifyContent: "space-between", borderLeft: "2px solid var(--line, rgba(99,179,237,.2))" }}
          onClick={() => (select({ kind: "task", id: t.id }), onClose())}
        >
          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{t.title}</span>
          <span style={{ opacity: 0.6, flex: "none" }}>{t.status.replace("_", " ")}</span>
        </div>
      ))}
    </div>,
    document.body,
  );
}
