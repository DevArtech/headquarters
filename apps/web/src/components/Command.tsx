import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { GarthMessage } from "@hq/protocol";
import { activeChannelOf, CLIENT_ID, interruptSpeech, post, useStore } from "../store";
import { discardMessage, isStale, isVisible, queueMessage, sendMessageNow, STALE_MS, useOutbox, type QueuedMessage } from "../outbox";
import { stt, type Heard, type MicState, type Recording } from "../stt";
import { tts } from "../tts";
import { Markdown } from "./Markdown";

const FOLLOW_UP_TICK_MS = 200;
const FOLLOW_UP_QUIET_MS = 500; // how long the voice must have been silent before the mic opens: not between two clips
const FOLLOW_UP_GIVE_UP_MS = 5 * 60_000;

/** Whether a reply ends on a question, past any closing quote or formatting. */
const asksBack = (text: string) => /\?[\s"'”’*_)\]]*$/.test(text);

/** The one persistent control:a command line to G.A.R.T.H., its latest words, and anything that needs you. */
export function Command() {
  const state = useStore((s) => s.state);
  const streaming = useStore((s) => s.streaming);
  const select = useStore((s) => s.select);
  const activity = useStore((s) => s.activity);
  const voiceOn = useStore((s) => s.voiceOn);
  const voiceSpeaking = useStore((s) => s.voiceSpeaking);
  const setVoice = useStore((s) => s.setVoice);
  const channel = useStore(activeChannelOf);
  const [text, setText] = useState("");
  const [panel, setPanel] = useState<null | "history" | "inbox">(null);
  const [micError, setMicError] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const mic = useMic();
  /** The operator last spoke rather than typed: the id of the last line before their words, so only a reply to them counts. */
  const followUp = useRef<{ channelId?: string; after?: string } | null>(null);
  const followUpWait = useRef<ReturnType<typeof setInterval>>();
  const disarmFollowUp = () => {
    followUp.current = null;
    clearInterval(followUpWait.current);
  };

  const notes = state?.notifications;
  const transcript = channel?.transcript;
  const decision = useMemo(() => [...(notes ?? [])].reverse().find((n) => n.decision && !n.decision.answer), [notes]);
  const unread = (notes ?? []).filter((n) => !n.read && !n.decision).length;
  const lastLine = useMemo(() => [...(transcript ?? [])].reverse().find((m) => m.role !== "user"), [transcript]);
  // The line each channel ended on when this page first saw it: already said, so not re-captioned on load
  // or when switching channels. Only words that arrive afterwards get a caption.
  const seenAtLoad = useRef(new Map<string, string | null>());
  if (channel && transcript && !seenAtLoad.current.has(channel.id)) seenAtLoad.current.set(channel.id, lastLine?.id ?? null);
  const fresh = lastLine && channel && seenAtLoad.current.get(channel.id) !== lastLine.id ? lastLine : undefined;
  const caption = streaming || fresh?.text || "";

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const typing = ["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement?.tagName ?? "");
      if (e.key === "/" && !typing) {
        e.preventDefault();
        input.current?.focus();
      } else if (e.key === "Escape") {
        disarmFollowUp();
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

  // a tapped phone notification without a task opens the inbox (push.ts)
  useEffect(() => {
    const open = () => {
      setPanel("inbox");
      for (const n of useStore.getState().state?.notifications ?? []) if (!n.read && !n.decision) post(`/api/notifications/${n.id}/read`);
    };
    window.addEventListener("hq:open-inbox", open);
    return () => window.removeEventListener("hq:open-inbox", open);
  }, []);

  // the channel in view; before the first snapshot (HQ restarting), the one this browser remembers
  const target = () => channel?.id ?? useStore.getState().activeChannelId ?? undefined;
  const send = () => {
    const t = text.trim();
    if (!t) return;
    setText("");
    setPanel(null);
    interruptSpeech();
    disarmFollowUp(); // typing: they aren't talking any more
    queueMessage(t, target());
  };
  // the recording goes only once its text is safely in the outbox, under the recording's id
  const sayHeard = (h: Heard | null) => {
    if (!h) return;
    setPanel(null);
    interruptSpeech();
    disarmFollowUp();
    const now = activeChannelOf(useStore.getState());
    followUp.current = { channelId: h.channelId ?? now?.id, after: now?.transcript.at(-1)?.id };
    queueMessage(h.text, h.channelId, h.id);
    stt.discard(h.id);
  };
  const listen = () => {
    setMicError("");
    stt
      .listen(target())
      .then(sayHeard)
      .catch((e) => setMicError(e.message));
  };
  // press to talk; press again (or pause) to send
  const talk = () => {
    disarmFollowUp();
    if (mic === "listening") return stt.stop();
    listen();
  };

  // A voice exchange where G.A.R.T.H.'s reply ends on a question: once it has finished saying so, listen for the answer.
  // One try per reply (stt gives up after a silence). Never with the page out of sight: no open mic in a pocket.
  const lastId = transcript?.at(-1)?.id;
  useEffect(() => {
    const armed = followUp.current;
    const last = transcript?.at(-1);
    if (!armed || !channel || channel.id !== armed.channelId || channel.state !== "idle") return;
    if (!last || last.role !== "garth" || last.id === armed.after) return;
    followUp.current = null;
    if (!asksBack(last.text)) return;
    let quiet = 0;
    let waited = 0;
    followUpWait.current = setInterval(() => {
      const s = useStore.getState();
      const stillOn = !document.hidden && stt.state === "idle" && !input.current?.value && activeChannelOf(s)?.id === armed.channelId
        && activeChannelOf(s)?.state === "idle" && !s.state?.notifications.some((n) => n.decision && !n.decision.answer);
      waited += FOLLOW_UP_TICK_MS;
      if (!stillOn || waited > FOLLOW_UP_GIVE_UP_MS) return disarmFollowUp();
      quiet = tts.busy ? 0 : quiet + FOLLOW_UP_TICK_MS;
      if (quiet < FOLLOW_UP_QUIET_MS) return;
      disarmFollowUp();
      listen();
    }, FOLLOW_UP_TICK_MS);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lastId, channel?.id, channel?.state]);
  useEffect(() => disarmFollowUp, []);
  const retryRecording = (id: string) => void stt.retry(id).then(sayHeard, () => {}); // failed again: it stays listed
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
              {n.body && <div className="b"><Markdown text={n.body} /></div>}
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
        <Caption text={caption} live={!!streaming} talking={!!streaming || voiceSpeaking} onOpen={() => setPanel("history")} />
      )}

      <Pending activeChannelId={channel?.id} mic={mic} micError={micError} onDismissMicError={() => setMicError("")} onRetryRecording={retryRecording} />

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
          <div className="what"><Markdown text={streaming} /></div>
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
            <div className="what"><Markdown text={m.text} /></div>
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

function useFailedRecordings() {
  const [list, setList] = useState<Recording[]>(stt.failed);
  useEffect(() => {
    setList(stt.failed); // may have loaded from IndexedDB before this subscribed
    return stt.onFailed(setList);
  }, []);
  return list;
}

function messageStatus(m: QueuedMessage, stale: boolean) {
  if (m.problem === "refused") return "HQ refused this";
  if (stale) return `Not sent; ${Math.floor((Date.now() - m.at) / 60_000)} min old`;
  if (m.problem === "signin") return "Not sent yet; sign in to send";
  return m.problem === "failed" ? "Not sent yet; will retry" : "Sending…";
}

/** What hasn't reached G.A.R.T.H. yet: queued messages, recordings to transcribe again, and a mic that wouldn't start. */
function Pending({ activeChannelId, mic, micError, onDismissMicError, onRetryRecording }: {
  activeChannelId?: string;
  mic: MicState;
  micError: string;
  onDismissMicError: () => void;
  onRetryRecording: (id: string) => void;
}) {
  const channels = useStore((s) => s.state?.garth.channels);
  const messages = useOutbox().filter((m) => isVisible(m));
  const recordings = useFailedRecordings();
  if (!messages.length && !recordings.length && !micError) return null;
  // named only when it isn't the channel in view, since that's where it could surprise
  const where = (channelId?: string) => {
    if (!channelId || !channels || channelId === activeChannelId) return null;
    return <span className="pending-channel">#{channels.find((c) => c.id === channelId)?.name ?? "deleted channel"}</span>;
  };
  const busy = mic === "listening" || mic === "transcribing";
  return (
    <div className="pending">
      {micError && (
        <div className="pending-item">
          <span className="pending-status">{micError}</span>
          <button onClick={onDismissMicError}>Dismiss</button>
        </div>
      )}
      {recordings.map((r) => (
        <div key={r.id} className="pending-item">
          {where(r.channelId)}
          <span className="pending-text">Recording, {Math.max(1, Math.round(r.pcm.length / 16_000))} s</span>
          <span className="pending-status">Not transcribed</span>
          <button onClick={() => onRetryRecording(r.id)} disabled={busy}>Retry</button>
          <button onClick={() => stt.discard(r.id)}>Discard</button>
        </div>
      ))}
      {messages.map((m) => {
        const stale = isStale(m);
        const asks = stale || m.problem === "refused"; // won't go on its own, so the operator decides
        return (
          <div key={m.id} className={`pending-item ${asks ? "asks" : ""}`}>
            {where(m.channelId)}
            <span className="pending-text" title={m.text}>{m.text}</span>
            <span className="pending-status">{messageStatus(m, stale)}</span>
            {asks && <button onClick={() => sendMessageNow(m.id)}>Send</button>}
            <button onClick={() => discardMessage(m.id)}>{asks ? "Discard" : "Cancel"}</button>
          </div>
        );
      })}
    </div>
  );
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

const CAPTION_LINGER_MS = 3000;
const CAPTION_FADE_MS = 600; // matches .caption.gone in styles.css

/**
 * G.A.R.T.H.'s latest words, in full. Long replies scroll; while a reply streams in, the caption stays
 * on the newest words unless the operator has scrolled up to read. Once G.A.R.T.H. has finished writing and
 * speaking, the caption lingers a few seconds (longer while hovered) and then fades out of the way.
 */
function Caption({ text, live, talking, onOpen }: { text: string; live: boolean; talking: boolean; onOpen: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const [above, setAbove] = useState(false); // text scrolled out of view above: fade the top edge
  const [long, setLong] = useState(false); // more than two lines: give it a backing so it reads over the graph
  // fade out, then give up its space so the activity line above drops back down to the bar
  const [phase, setPhase] = useState<"shown" | "fading" | "gone">("shown");
  const [hover, setHover] = useState(false);
  useEffect(() => {
    setPhase("shown");
    if (talking || hover) return;
    const fade = setTimeout(() => setPhase("fading"), CAPTION_LINGER_MS);
    const gone = setTimeout(() => setPhase("gone"), CAPTION_LINGER_MS + CAPTION_FADE_MS);
    return () => (clearTimeout(fade), clearTimeout(gone));
  }, [text, talking, hover]);
  const collapsed = phase === "gone";
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || collapsed) return;
    if (pinned.current) el.scrollTop = el.scrollHeight;
    setAbove(el.scrollTop > 2);
    setLong(el.scrollHeight > 48);
  }, [text, collapsed]);
  return (
    <div
      ref={ref}
      className={`caption ${live ? "live" : ""} ${above ? "above" : ""} ${long ? "long" : ""} ${phase === "shown" ? "" : "gone"} ${collapsed ? "collapsed" : ""}`}
      onClick={onOpen}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onScroll={(e) => {
        const el = e.currentTarget;
        pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
        setAbove(el.scrollTop > 2);
      }}
      title="Show transcript"
    >
      <Markdown text={text} />
    </div>
  );
}
