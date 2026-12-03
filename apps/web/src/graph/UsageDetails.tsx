import { useEffect, useRef, useState, type MouseEvent, type PointerEvent as ReactPointerEvent } from "react";
import { createPortal } from "react-dom";
import { USAGE_SERVICE_NAME, USAGE_STALE_MS, type UsageAccount } from "@hq/protocol";
import { activeChannelOf, useStore } from "../store";
import { ResetBurn } from "./ResetBurn";
import { currentFigure, orbUsage, usageServiceForBrain, type UsageArc } from "./usage-arcs";

/** How many screen pixels from an arc still counts as on it: rings are fine, and on a phone the graph is zoomed out. */
export const SLOP_MOUSE = 3;
export const SLOP_TOUCH = 14;
/** The 3D graph's gauge: its arcs sit among points and specks, so its whole band takes the pointer (the operator's wish). */
export const SLOP_3D_MOUSE = 10;
export const SLOP_3D_TOUCH = 20;

const fmtAge = (ts: number, now: number) => {
  const s = Math.max(0, Math.round((now - ts) / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 172_800) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86_400)} days ago`;
};
const fmtReset = (ts: number) => new Date(ts).toLocaleString([], { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

type Open = { arc: UsageArc; x: number; y: number; pinned: boolean };

/**
 * The pointer side of the orb's usage instrument, for the hub to spread on itself. A click on an arc opens its details and
 * goes no further; any other click goes on to the orb, which focuses the command line.
 */
export function useUsagePointer(slop: { mouse: number; touch: number } = { mouse: SLOP_MOUSE, touch: SLOP_TOUCH }) {
  const [open, setOpen] = useState<Open | null>(null);
  const channel = useStore(activeChannelOf);
  useEffect(() => setOpen(null), [channel?.id, channel?.brain]);
  const openRef = useRef(open);
  openRef.current = open;

  useEffect(() => {
    if (!open?.pinned) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(null);
    const onDown = (e: PointerEvent) => {
      const t = e.target as Element;
      // .usage-zone: the 3D graph, where the whole view stands in for the hub (its own clicks decide, below)
      if (!t.closest?.(".usage-pop") && !t.closest?.(".hub") && !t.closest?.(".usage-zone")) setOpen(null);
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("pointerdown", onDown);
    return () => (window.removeEventListener("keydown", onKey), window.removeEventListener("pointerdown", onDown));
  }, [open?.pinned]);

  const handlers = {
    onPointerMove(e: ReactPointerEvent<HTMLDivElement>) {
      if (e.pointerType !== "mouse" || openRef.current?.pinned) return;
      const arc = orbUsage.hit?.(e.clientX, e.clientY, slop.mouse) ?? null;
      e.currentTarget.style.cursor = arc ? "pointer" : "";
      const was = openRef.current?.arc;
      if (arc?.windowId === was?.windowId && arc?.accountKey === was?.accountKey) return;
      setOpen(arc ? { arc, x: e.clientX, y: e.clientY, pinned: false } : null);
    },
    onPointerLeave(e: ReactPointerEvent<HTMLDivElement>) {
      e.currentTarget.style.cursor = "";
      if (!openRef.current?.pinned) setOpen(null);
    },
    onClickCapture(e: MouseEvent<HTMLDivElement>) {
      // portalled to the body, but React still brings the popup's own clicks through here: they aren't clicks on the orb
      if ((e.target as Element).closest?.(".usage-pop")) return;
      const touch = (e.nativeEvent as globalThis.PointerEvent).pointerType !== "mouse";
      const arc = orbUsage.hit?.(e.clientX, e.clientY, touch ? slop.touch : slop.mouse);
      if (!arc) {
        if (openRef.current?.pinned) setOpen(null);
        return;
      }
      e.stopPropagation();
      const was = openRef.current;
      setOpen(was?.pinned && was.arc.windowId === arc.windowId && was.arc.accountKey === arc.accountKey ? null : { arc, x: e.clientX, y: e.clientY, pinned: true });
    },
  };
  return { handlers, popup: open && <UsageDetails arc={open.arc} x={open.x} y={open.y} pinned={open.pinned} /> };
}

/** Portalled out of the graph, so it stays readable however far the graph is zoomed out. On a phone: a sheet along the bottom (CSS). */
function UsageDetails({ arc, x, y, pinned }: { arc: UsageArc; x: number; y: number; pinned: boolean }) {
  const stored: UsageAccount | undefined = useStore((s) => s.state?.usage?.find((u) => u.key === arc.accountKey));
  const brain = useStore((s) => activeChannelOf(s)?.brain);
  const a: UsageAccount | undefined = stored ?? (arc.accountKey === "cursor:unavailable" ? {
    key: arc.accountKey, service: "cursor", stale: false, windows: [], outposts: [], reasons: [],
    link: "https://cursor.com/dashboard?tab=usage",
  } : undefined);
  if (!a || a.service !== usageServiceForBrain(brain)) return null;
  const now = Date.now();
  const old = !a.readAt || now - a.readAt > USAGE_STALE_MS;
  const style = { left: Math.max(170, Math.min(window.innerWidth - 170, x)), bottom: Math.max(12, window.innerHeight - y + 14) };
  return createPortal(
    // React carries clicks out of a portal to the graph node behind it, which would open its inspector
    <div className={`usage-pop ${old ? "stale" : ""}`} style={style} role="status" onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
      <div className="usage-pop-h">
        <b>{USAGE_SERVICE_NAME[a.service]}</b>
        {a.plan && <span>{a.plan}</span>}
      </div>
      {arc.used === undefined && <small>Usage unavailable</small>}
      {a.link && <a href={a.link} target="_blank" rel="noopener noreferrer">View usage dashboard</a>}
      {a.windows.map((w) => {
        const used = currentFigure(w, now);
        return (
          <div className={`usage-row ${w.id === arc.windowId ? "on" : ""}`} key={w.id}>
            <div className="usage-row-t">
              <span>{w.label}</span>
              <span>{used !== undefined ? `${Math.round(used)}% used · ${Math.round(100 - used)}% left` : "unavailable"}</span>
            </div>
            <i className={`usage-bar ${used === undefined ? "unknown" : ""}`}>{used !== undefined && <i style={{ width: `${Math.max(used, 1)}%` }} />}</i>
            {w.resetsAt && <small>{w.resetsAt > now ? `resets ${fmtReset(w.resetsAt)}` : `reset ${fmtReset(w.resetsAt)}, nothing read since`}</small>}
          </div>
        );
      })}
      {a.credits !== undefined && <small>credits: {a.credits}</small>}
      <ResetBurn account={a} pinned={pinned} now={now} />
      <small className="usage-age">{a.readAt ? `read ${fmtAge(a.readAt, now)}${a.source ? `, from ${a.source}` : ""}` : "no reading yet"}</small>
      <small>on {a.outposts.map((o) => o.name.replace(".local", "") + (o.online ? "" : " (offline)")).join(", ") || "no outpost"}</small>
      {a.reasons.map((r) => <small key={r}>{r}</small>)}
    </div>,
    document.body,
  );
}
