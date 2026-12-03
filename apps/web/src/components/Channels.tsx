import { useEffect, useRef, useState } from "react";
import { BRAIN_NAME } from "@hq/protocol";
import { activeChannelOf, post, useStore } from "../store";

/**
 * The top-left corner: the channel G.A.R.T.H. is talking in (its light shows the link to HQ), opening a list
 * to switch, start or delete channels.
 */
export function Channels() {
  const connected = useStore((s) => s.connected);
  const offline = useStore((s) => s.offline);
  const channel = useStore(activeChannelOf);
  const setChannel = useStore((s) => s.setChannel);
  const channels = useStore((s) => s.state?.garth.channels) ?? [];
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  // close on Esc or a click anywhere else
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    const onDown = (e: PointerEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    window.addEventListener("keydown", onKey);
    window.addEventListener("pointerdown", onDown);
    return () => (window.removeEventListener("keydown", onKey), window.removeEventListener("pointerdown", onDown));
  }, [open]);

  const switchTo = (id: string) => {
    setChannel(id);
    setOpen(false);
    document.getElementById("garth-input")?.focus();
  };
  const newChannel = () =>
    post("/api/channels", {})
      .then((c: { id: string }) => switchTo(c.id))
      .catch((e) => alert(e.message));

  return (
    <div className="corner" ref={ref}>
      <button className={`chan-chip ${open ? "on" : ""}`} onClick={() => setOpen((o) => !o)} title={connected ? "Channels" : "Channels (HQ disconnected)"}>
        <i className={`led ${offline ? "offline" : "online"}`} />
        <span># {channel?.name ?? "General"}</span>
        {connected && channel?.state && channel.state !== "idle" && <i className="led running" />}
        <span className="caret">▾</span>
      </button>
      {open && (
        <div className="sheet chan-sheet">
          <button className="new-channel" onClick={newChannel}>+ New channel</button>
          {channels.map((c) => {
            const last = [...c.transcript].reverse().find((m) => m.role !== "system");
            return (
              <div key={c.id} className={`chan ${c.id === channel?.id ? "on" : ""}`} onClick={() => switchTo(c.id)}>
                <div className="chan-head">
                  <span className="chan-name"># {c.name}</span>
                  <span className="chan-brain">{BRAIN_NAME[c.brain]}</span>
                  {connected && c.state !== "idle" && <i className="led running" />}
                  <span className="time">{ago(c.updatedAt)}</span>
                  {c.id !== "general" && (
                    <button
                      className="chan-del"
                      title="Delete channel"
                      onClick={(e) => {
                        e.stopPropagation();
                        if (!confirm(`Delete "${c.name}" and its history?`)) return;
                        fetch(`/api/channels/${c.id}`, { method: "DELETE" }).then(() => c.id === channel?.id && setChannel("general"));
                      }}
                    >
                      ×
                    </button>
                  )}
                </div>
                {last && <div className="chan-last">{last.role === "user" ? "You: " : ""}{last.text}</div>}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function ago(ts: number) {
  const s = (Date.now() - ts) / 1000;
  if (s < 60) return "now";
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}
