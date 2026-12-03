import { useEffect, useState } from "react";
import { fromGarth, lineageKind, parentIdsOf, type Harness, type Outpost, type Task, type TaskEvent } from "@hq/protocol";
import { onTaskEvent, post, useStore } from "../store";

/** The operator's phone (PHONE_DEVICE_ID in apps/hq/src/world.ts): only G.A.R.T.H. can use it, so no files and no dispatch here. */
const PHONE_DEVICE = "hq-phone";

function PhoneView({ o }: { o: Outpost }) {
  return (
    <div className="inspector">
      <div className="h">{o.name}</div>
      <Row k="status" v={o.status} />
      {o.status !== "online" && <Row k="last seen" v={new Date(o.lastSeen).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })} />}
      <Row k="device" v="phone (G.A.R.T.H. only)" />
      <Row k="harnesses" v="none" />
    </div>
  );
}

export function Inspector() {
  const state = useStore((s) => s.state);
  const sel = useStore((s) => s.selected);
  if (!state || !sel || sel.kind === "hq") return null;
  if (sel.kind === "outpost") {
    const o = state.outposts.find((x) => x.id === sel.id);
    if (o?.id === PHONE_DEVICE) return <PhoneView o={o} />;
    return o ? <OutpostView o={o} /> : null;
  }
  if (sel.kind === "task") {
    const t = state.tasks.find((x) => x.id === sel.id);
    return t ? <TaskView t={t} all={state.tasks} /> : null;
  }
  const a = state.agents.find((x) => x.id === sel.id);
  return a ? (
    <div className="inspector">
      <div className="h">{a.title ?? a.id}</div>
      <Row k="harness" v={a.harness} /><Row k="lane" v={a.lane} /><Row k="status" v={a.status} /><Row k="session" v={a.sessionId ?? "—"} />
    </div>
  ) : null;
}

const Row = ({ k, v }: { k: string; v: string }) => <div className="row"><span>{k}</span><b>{v}</b></div>;

const MAX_EVENTS = 500; // HQ keeps at most this many per task (apps/hq/src/tasks.ts)
const evKey = (e: TaskEvent) => `${e.ts}|${e.type}|${JSON.stringify(e.payload ?? null)}`;

/**
 * A task's full event list: snapshots carry only its latest few, so fetch the list when the task is opened and
 * append live `task.event`s after it. Refetched when the snapshot's count disagrees (e.g. a restart's marker,
 * which isn't sent live). Until the fetch lands, the snapshot's few are shown.
 */
function useTaskEvents(t: Task): TaskEvent[] {
  const [full, setFull] = useState<{ id: string; events: TaskEvent[] } | null>(null);
  const [nonce, setNonce] = useState(0);
  useEffect(() => {
    let loaded: TaskEvent[] | null = null;
    const early: TaskEvent[] = []; // live events that arrive while the fetch is in flight
    let gone = false;
    const off = onTaskEvent((id, e) => {
      if (id !== t.id) return;
      if (!loaded) return void early.push(e);
      loaded = [...loaded, e].slice(-MAX_EVENTS);
      setFull({ id: t.id, events: loaded });
    });
    fetch(`/api/tasks/${encodeURIComponent(t.id)}/events`)
      .then((r) => (r.ok ? (r.json() as Promise<{ events: TaskEvent[] }>) : Promise.reject(new Error(r.statusText))))
      .then(({ events }) => {
        if (gone) return;
        // an early event may already be in the fetched list
        const have = new Set(events.slice(-early.length - 5).map(evKey));
        loaded = [...events, ...early.filter((e) => !have.has(evKey(e)))].slice(-MAX_EVENTS);
        setFull({ id: t.id, events: loaded });
      })
      .catch(() => {}); // keep showing the snapshot's few
    return () => ((gone = true), off());
  }, [t.id, nonce]);
  const mine = full?.id === t.id ? full.events : null;
  // out of step with HQ (an event that wasn't sent live): fetch again
  useEffect(() => {
    if (mine && t.eventCount !== undefined && mine.length !== t.eventCount) setNonce((n) => n + 1);
  }, [t.eventCount]);
  return mine ?? t.events;
}

function TaskView({ t, all }: { t: Task; all: Task[] }) {
  const [reply, setReply] = useState("");
  const events = useTaskEvents(t);
  const select = useStore((s) => s.select);
  // asked to show one event (a line of the 3D graph's run memory): the events round it, that one marked and in view
  const jumpTs = useStore((s) => (s.inspectAt?.taskId === t.id ? s.inspectAt.ts : null));
  const jumpAt = jumpTs === null ? -1 : events.findIndex((e) => e.ts === jumpTs);
  const from = jumpAt >= 0 && jumpAt < events.length - 60 ? Math.max(0, jumpAt - 10) : Math.max(0, events.length - 60);
  const shownEvents = events.slice(from, Math.max(from + 60, jumpAt + 1));
  useEffect(() => {
    if (jumpAt >= 0) document.querySelector(".inspector .ev.jump")?.scrollIntoView({ block: "center" });
  }, [jumpAt, jumpTs]);
  // its lineage: the tasks it came from (none: G.A.R.T.H. started it), and the tasks it led to
  const parents = parentIdsOf(t).flatMap((id) => all.find((x) => x.id === id) ?? []);
  const children = all.filter((x) => parentIdsOf(x).includes(t.id));
  const active = t.status === "running" || t.status === "needs_input" || t.status === "queued" || t.status === "reconnecting";
  return (
    <div className="inspector">
      <div className="h">{t.title}</div>
      <Row k="status" v={t.status === "reconnecting" ? "reconnecting — HQ restarted; waiting for its outpost" : t.status === "failed" && t.usageLimit ? "failed — usage limit" : t.status} />
      {t.status === "failed" && t.usageLimit && (
        <Row k="limit" v={`${t.usageLimit.service === "claude" ? "Claude" : "Codex"} ${t.usageLimit.window ?? "usage"} limit; resets ${t.usageLimit.estimated ? "≈ " : ""}${new Date(t.usageLimit.resetsAt).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" })}, then G.A.R.T.H. resumes it`} />
      )}
      <Row k="cloud" v={t.topic ?? "—"} />
      <Row k="where" v={`${t.harness} · ${t.lane}`} />
      <Row k="cwd" v={t.cwd ?? "~"} />
      <Row k="id" v={t.id} />
      <div className="files">
        {fromGarth(t, parents) && <div>↖ from: G.A.R.T.H.{parents.length ? ", at your request" : ""}</div>}
        {parents.map((p) => (
          <div key={p.id} className="d" onClick={() => select({ kind: "task", id: p.id })}>
            ↖ {lineageKind(p) === "retry" ? "retry of" : "builds on"}: {p.title} ({p.status})
          </div>
        ))}
        {children.map((x) => <div key={x.id} className="d" onClick={() => select({ kind: "task", id: x.id })}>↘ led to: {x.title} ({x.status})</div>)}
      </div>
      <pre>{t.instruction}</pre>
      {t.result && <><div className="row"><span>result</span></div><pre>{t.result}</pre></>}
      {t.error && <><div className="row"><span>error</span></div><pre style={{ color: t.usageLimit ? "var(--amber)" : "var(--red)" }}>{t.error}</pre></>}
      <div className="row"><span>events ({Math.max(events.length, t.eventCount ?? 0)})</span></div>
      <div className="events">
        {shownEvents.map((e, i) => (
          <div
            key={from + i}
            className={`ev ${e.type}${from + i === jumpAt ? " jump" : ""}`}
            style={from + i === jumpAt ? { outline: "1px solid var(--cyan)", outlineOffset: 2 } : undefined}
          >
            <span className="k">{e.type}</span>{fmt(e.payload)}
          </div>
        ))}
      </div>
      {active && (
        <div className="form">
          <textarea placeholder="Send a follow-up to this agent…" value={reply} onChange={(e) => setReply(e.target.value)} />
          <div className="actions">
            <button className="btn" disabled={!reply.trim() || !t.agentId || t.status === "reconnecting"}onClick={() => (post(`/api/tasks/${t.id}/send`, { text: reply }).catch((e) => alert(e.message)), setReply(""))}>Send</button>
            <button className="btn danger" onClick={() => post(`/api/tasks/${t.id}/cancel`)}>Cancel</button>
          </div>
        </div>
      )}
    </div>
  );
}

function OutpostView({ o }: { o: Outpost }) {
  const [dir, setDir] = useState(o.home);
  const [entries, setEntries] = useState<Array<{ name: string; dir: boolean }>>([]);
  const [file, setFile] = useState<{ path: string; content: string } | null>(null);
  useEffect(() => {
    setFile(null);
    post(`/api/outposts/${o.id}/fs`, { op: "list", path: dir }).then(setEntries).catch(() => setEntries([]));
  }, [dir, o.id, o.status]);
  const parent = dir.replace(/\/[^/]+\/?$/, "") || "/";
  return (
    <div className="inspector">
      <div className="h">{o.name}</div>
      <Row k="status" v={o.authRejected && o.status !== "online" ? "token rejected" : o.status} />
      {o.status !== "online" && <Row k="last seen" v={new Date(o.lastSeen).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })} />}
      <Row k="platform" v={o.platform} />
      <Row k="harnesses" v={o.harnesses.map((h) => `${h.id}${h.available ? "" : " (missing)"}`).join(", ")} />
      <div className="row"><span>files</span><b>{dir}</b></div>
      <div className="files">
        <div className="d" onClick={() => setDir(parent)}>↑ ..</div>
        {entries.map((e) => (
          <div key={e.name} className={e.dir ? "d" : ""} onClick={() => (e.dir ? setDir(`${dir.replace(/\/$/, "")}/${e.name}`) : post(`/api/outposts/${o.id}/fs`, { op: "read", path: `${dir.replace(/\/$/, "")}/${e.name}`, }).then((r) => setFile({ path: e.name, content: r.content })))}>
            {e.dir ? "▸ " : "· "}{e.name}
          </div>
        ))}
      </div>
      {file && <><div className="row"><span>{file.path}</span></div><pre>{file.content.slice(0, 6000)}</pre></>}
      <QuickDispatch outposts={[o]} cwd={dir} />
    </div>
  );
}

function QuickDispatch({ outposts, cwd }: { outposts: Outpost[]; cwd?: string }) {
  const online = outposts.filter((o) => o.status === "online");
  const [outpostId, setOutpostId] = useState(online[0]?.id ?? "");
  const [harness, setHarness] = useState<Harness>("claude");
  const [lane, setLane] = useState<"local" | "cloud">("local");
  const [title, setTitle] = useState("");
  const [instruction, setInstruction] = useState("");
  useEffect(() => { if (!online.some((o) => o.id === outpostId)) setOutpostId(online[0]?.id ?? ""); }, [outposts]);
  const go = () =>
    post("/api/tasks", { title: title || instruction.slice(0, 50), instruction, outpostId, harness, lane, cwd })
      .then(() => (setTitle(""), setInstruction("")))
      .catch((e) => alert(e.message));
  return (
    <div className="form">
      <div className="row"><span>dispatch directly</span></div>
      <select value={outpostId} onChange={(e) => setOutpostId(e.target.value)}>{online.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}</select>
      <div style={{ display: "flex", gap: 6 }}>
        <select value={harness} onChange={(e) => setHarness(e.target.value as Harness)} style={{ flex: 1 }}><option value="claude">claude</option><option value="codex">codex</option><option value="shell">shell</option></select>
        <select value={lane} onChange={(e) => setLane(e.target.value as "local")} style={{ flex: 1 }}><option value="local">local</option><option value="cloud">cloud</option></select>
      </div>
      <input placeholder="Title (optional)" value={title} onChange={(e) => setTitle(e.target.value)} />
      <textarea placeholder={harness === "shell" ? "Command to run" : "Instruction for the agent"} value={instruction} onChange={(e) => setInstruction(e.target.value)} />
      <button className="btn" disabled={!instruction.trim() || !outpostId} onClick={go}>Dispatch</button>
    </div>
  );
}

function fmt(p: unknown): string {
  if (p == null) return "";
  if (typeof p === "string") return p.length > 400 ? p.slice(0, 400) + "…" : p;
  const s = JSON.stringify(p);
  return s.length > 400 ? s.slice(0, 400) + "…" : s;
}
