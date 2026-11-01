import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { GarthMessage } from "@hq/protocol";
import { activeChannelOf, CLIENT_ID, post, useStore } from "../store";
import { stt, type MicState } from "../stt";
import { tts } from "../tts";

/** The one persistent control: a command line to G.A.R.T.H., its latest words, and anything that needs you. */
export function Command() {
  const state = useStore((s) => s.state);
  const streaming = useStore((s) => s.streaming);
  const select = useStore((s) => s.select);
  const activity = useStore((s) => s.activity);
  const voiceOn = useStore((s) => s.voiceOn);
  const setVoice = useStore((s) => s.setVoice);
  const channel = useStore(activeChannelOf);
  const [text, setText] = useState("");
  const [panel, setPanel] = useState<null | "history" | "inbox">(null);
  const input = useRef<HTMLInputElement>(null);
  const mic = useMic();

  const notes = state?.notifications;
  const transcript = channel?.transcript;
  const decision = useMemo(() => [...(notes ?? [])].reverse().find((n) => n.decision && !n.decision.answer), [notes]);
  const unread = (notes ?? []).filter((n) => !n.read && !n.decision).length;
  const lastLine = useMemo(() => [...(transcript ?? [])].reverse().find((m) => m.role !== "user"), [transcript]);
  const caption = streaming || lastLine?.text || "";

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const typing = ["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement?.tagName ?? "");
      if (e.key === "/" && !typing) {
        e.preventDefault();
        input.current?.focus();
      } else if (e.key === "Escape") {
        tts.stop();
        stt.cancel();
        setPanel(null);
        select(null);
        input.current?.blur();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [select]);

  const say = (t: string) => {
    setPanel(null);
    post("/api/garth", { text: t, channelId: channel?.id, clientId: CLIENT_ID }).catch((e) => alert(e.message));
  };
  const send = () => {
    const t = text.trim();
    if (!t) return;
    setText("");
    say(t);
  };
  // press to talk; press again (or pause) to send
  const talk = () => {
    if (mic === "listening") return stt.stop();
    stt
      .listen()
      .then((t) => t && say(t))
      .catch((e) => alert(e.message));
  };
  const toggleInbox = () => {
    setPanel((p) => (p === "inbox" ? null : "inbox"));
    for (const n of notes ?? []) if (!n.read && !n.decision) post(`/api/notifications/${n.id}/read`);
  };

  return (
    <div className={`command ${stt.available ? "has-mic" : ""}`}>
      {panel === "history" && <History transcript={transcript ?? []} />}
      {panel === "inbox" && (
        <div className="sheet">
          {(notes ?? []).length === 0 && <div className="sheet-empty">Nothing needs you.</div>}
          {(notes ?? []).map((n) => (
            <div
              key={n.id}
              className={`note ${n.level}`}
              onClick={() => n.taskId && (select({ kind: "task", id: n.taskId }), setPanel(null))}
            >
              <span className="time">{new Date(n.ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</span>
              <div className="t">{n.title}</div>
              {n.body && <div className="b">{n.body}</div>}
              {n.decision?.answer && <div className="b">→ {n.decision.answer}</div>}
            </div>
          ))}
        </div>
      )}

      {decision && (
        <div className="decision">
          <div className="decision-tag">Decision required</div>
          <div className="decision-q">{decision.decision!.question}</div>
          <div className="decision-opts">
            {decision.decision!.options.map((o) => (
              <button key={o} onClick={() => post(`/api/notifications/${decision.id}/answer`, { answer: o, clientId: CLIENT_ID })}>{o}</button>
            ))}
          </div>
        </div>
      )}

      {activity && !panel && !decision && <div className="activity">{activity}</div>}
      {caption && !panel && !decision && (
        <Caption text={caption} live={!!streaming} onOpen={() => setPanel("history")} />
      )}

      {stt.available && <MicButton state={mic} onClick={talk} />}
      <div className="bar">
        <button className="sigil" onClick={() => setPanel((p) => (p === "history" ? null : "history"))} title="Transcript">◆</button>
        <input
          id="garth-input"
          ref={input}
          value={text}
          autoComplete="off"
          spellCheck={false}
          placeholder={mic === "listening" ? "Listening…" : mic === "transcribing" ? "Transcribing…" : "Speak to G.A.R.T.H."}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && send()}
        />
        <kbd>/</kbd>
        {tts.available && (
          <button className={`voice ${voiceOn ? "on" : ""}`} onClick={() => setVoice(!voiceOn)} title={voiceOn ? "Mute G.A.R.T.H. (Esc stops speech)" : "Unmute G.A.R.T.H."}>
            <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
              <path d="M4 9h4l5-4v14l-5-4H4z" fill="currentColor" />
              {voiceOn ? (
                <path d="M16 8.5a5 5 0 0 1 0 7M18.5 6a8.5 8.5 0 0 1 0 12" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
              ) : (
                <path d="M16.5 9.5l5 5m0-5l-5 5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
              )}
            </svg>
          </button>
        )}
        <button className={`badge ${unread ? "hot" : ""}`} onClick={toggleInbox} title="Inbox">
          {unread || "◇"}
        </button>
      </div>
    </div>
  );
}

/**
 * Transcript sheet. Opens scrolled to the latest message and stays pinned to the bottom as new text
 * arrives, unless the operator has scrolled up to read. G.A.R.T.H.'s in-progress reply is shown as a
 * live last line.
 */
function History({ transcript }: { transcript: GarthMessage[] }) {
  const ref = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const streaming = useStore((s) => s.streaming);
  // before paint, so the sheet never flashes at the top
  useLayoutEffect(() => {
    const el = ref.current;
    if (el && pinned.current) el.scrollTop = el.scrollHeight;
  }, [transcript.length, streaming]);
  return (
    <div
      className="sheet"
      ref={ref}
      onScroll={(e) => {
        const el = e.currentTarget;
        pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
      }}
    >
      {transcript.length === 0 && !streaming && <div className="sheet-empty">No transmissions yet.</div>}
      <Lines transcript={transcript} />
      {streaming && (
        <div className="line garth live">
          <span className="who">G.A.R.T.H.</span>
          <span className="what">{streaming}</span>
        </div>
      )}
    </div>
  );
}

/** Re-renders only when a message is added, not on every snapshot or streamed token. */
const Lines = memo(
  function Lines({ transcript }: { transcript: GarthMessage[] }) {
    return (
      <>
        {transcript.map((m) => (
          <div key={m.id} className={`line ${m.role}`}>
            <span className="who">{m.role === "garth" ? "G.A.R.T.H." : m.role === "user" ? "YOU" : "SYS"}</span>
            <span className="what">{m.text}</span>
          </div>
        ))}
      </>
    );
  },
  (a, b) => a.transcript.length === b.transcript.length && a.transcript[a.transcript.length - 1]?.id === b.transcript[b.transcript.length - 1]?.id,
);

function useMic() {
  const [mic, setMic] = useState<MicState>(stt.state);
  useEffect(() => stt.onState(setMic), []);
  return mic;
}

/** Talk to G.A.R.T.H.: sits off the left end of the command bar; the ring follows the mic's level while listening. */
function MicButton({ state, onClick }: { state: MicState; onClick: () => void }) {
  const ref = useRef<HTMLButtonElement>(null);
  useEffect(() => stt.onLevel((l) => ref.current?.style.setProperty("--level", l.toFixed(2))), []);
  const title = !stt.supported
    ? "The microphone needs a secure page: open HQ on localhost or over HTTPS"
    : state === "listening"
      ? "Listening: pause or press again to send (Esc cancels)"
      : state === "transcribing"
        ? "Transcribing…"
        : "Talk to G.A.R.T.H.";
  return (
    <button ref={ref} className={`mic ${state}`} onClick={onClick} disabled={!stt.supported || state === "transcribing"} title={title}>
      <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
        <rect x="9" y="3" width="6" height="11" rx="3" fill="currentColor" />
        <path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
      </svg>
    </button>
  );
}

/**
 * G.A.R.T.H.'s latest words, in full. Long replies scroll; while a reply streams in, the caption stays
 * on the newest words unless the operator has scrolled up to read.
 */
function Caption({ text, live, onOpen }: { text: string; live: boolean; onOpen: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const [above, setAbove] = useState(false); // text scrolled out of view above: fade the top edge
  const [long, setLong] = useState(false); // more than two lines: give it a backing so it reads over the graph
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (pinned.current) el.scrollTop = el.scrollHeight;
    setAbove(el.scrollTop > 2);
    setLong(el.scrollHeight > 48);
  }, [text]);
  return (
    <div
      ref={ref}
      className={`caption ${live ? "live" : ""} ${above ? "above" : ""} ${long ? "long" : ""}`}
      onClick={onOpen}
      onScroll={(e) => {
        const el = e.currentTarget;
        pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
        setAbove(el.scrollTop > 2);
      }}
      title="Show transcript"
    >
      {text}
    </div>
  );
}
