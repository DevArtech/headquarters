import { useEffect, useRef, useState } from "react";
import { BRAIN_NAME, DEFAULT_PUSH_LEVELS, PushLevel, type Settings as SettingsT } from "@hq/protocol";
import { disablePush, enablePush, pushState, testPush, type PushState } from "../push";
import { post, useStore } from "../store";
import { CredentialsScreen } from "./Credentials";
import { AllowResets } from "../graph/ResetBurn";
import { useGraphMode } from "../graph/mode";
import { useXrMode } from "../xr/mode";

interface Voice {
  id: string;
  name: string;
  accent: string;
  gender: string;
  grade: string;
}

/**
 * Settings: the defaults for new channels and page loads. Changes apply immediately; G.A.R.T.H. can
 * change the same settings when asked, and this panel follows along.
 */
export function SettingsPanel() {
  const settings = useStore((s) => s.state?.settings);
  const brains = useStore((s) => s.state?.garth.brains ?? []);
  const channels = useStore((s) => s.state?.garth.channels ?? []);
  const [voices, setVoices] = useState<Voice[]>([]);
  const [error, setError] = useState("");
  const [credentialsOpen, setCredentialsOpen] = useState(false);
  const [model, setModel] = useState(settings?.model ?? "");
  const [speed, setSpeed] = useState(settings?.voiceSpeed ?? 1.05);
  const speedTimer = useRef<ReturnType<typeof setTimeout>>();

  useEffect(() => {
    fetch("/api/voices").then((r) => r.json()).then((v) => Array.isArray(v) && setVoices(v)).catch(() => {});
  }, []);
  // follow changes made elsewhere (e.g. by G.A.R.T.H.)
  useEffect(() => setModel(settings?.model ?? ""), [settings?.model]);
  useEffect(() => setSpeed(settings?.voiceSpeed ?? 1.05), [settings?.voiceSpeed]);

  if (!settings) return null;
  if (credentialsOpen) return <CredentialsScreen onClose={() => setCredentialsOpen(false)} />;
  const save = (patch: Partial<Record<keyof SettingsT, unknown>>) => {
    setError("");
    post("/api/settings", patch).catch((e) => setError(e.message));
  };
  const preferred = brains[0];
  const fixedChannel = !["last", "general", "new"].includes(settings.startupChannel);

  return (
    <div className="settings">
      <div className="h">Settings</div>
      <p className="hint">Defaults for new channels and when this page loads. You can also just ask G.A.R.T.H. to change any of these.</p>

      <section>
        <div className="sec">New channels</div>
        <label>
          <span>Brain</span>
          <select value={settings.brain ?? ""} onChange={(e) => save({ brain: e.target.value || null })}>
            <option value="">Automatic{preferred ? ` (${BRAIN_NAME[preferred]})` : ""}</option>
            {brains.map((b) => (
              <option key={b} value={b}>{BRAIN_NAME[b]}</option>
            ))}
          </select>
        </label>
        <label>
          <span>Model</span>
          <input
            value={model}
            placeholder="harness default"
            spellCheck={false}
            onChange={(e) => setModel(e.target.value)}
            onBlur={() => model !== (settings.model ?? "") && save({ model: model.trim() || null })}
            onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
          />
        </label>
        <p className="note">Existing channels keep their brain. To switch the current one, ask G.A.R.T.H.</p>
      </section>

      <section>
        <div className="sec">On page load</div>
        <label>
          <span>Open channel</span>
          <select value={settings.startupChannel} onChange={(e) => save({ startupChannel: e.target.value })}>
            <option value="last">Last used</option>
            <option value="general">General</option>
            <option value="new">A new channel</option>
            {channels
              .filter((c) => c.id !== "general")
              .map((c) => (
                <option key={c.id} value={c.id}># {c.name}</option>
              ))}
            {fixedChannel && !channels.some((c) => c.id === settings.startupChannel) && <option value={settings.startupChannel}>(deleted channel)</option>}
          </select>
        </label>
        <label className="row">
          <span>Voice on</span>
          <input type="checkbox" checked={settings.voiceOn} onChange={(e) => save({ voiceOn: e.target.checked })} />
        </label>
      </section>

      <section>
        <div className="sec">Voice</div>
        <label>
          <span>Voice</span>
          <select value={settings.voice ?? ""} onChange={(e) => save({ voice: e.target.value || null })}>
            <option value="">Default</option>
            {voices.map((v) => (
              <option key={v.id} value={v.id}>
                {v.name} · {v.accent} {v.gender.toLowerCase()} · {v.grade}
              </option>
            ))}
          </select>
        </label>
        <label>
          <span>Speed {speed.toFixed(2)}×</span>
          <input
            type="range"
            min={0.7}
            max={1.5}
            step={0.05}
            value={speed}
            onChange={(e) => {
              const v = Number(e.target.value);
              setSpeed(v);
              clearTimeout(speedTimer.current);
              speedTimer.current = setTimeout(() => save({ voiceSpeed: v }), 350);
            }}
          />
        </label>
        <button className="btn" onClick={() => preview(settings.voice)}>Test voice</button>
      </section>

      <section>
        <div className="sec">Brains</div>
        <label className="row">
          <span>Through bcl (context proxy)</span>
          <input type="checkbox" checked={!!settings.bcl} onChange={(e) => save({ bcl: e.target.checked })} />
        </label>
        <p className="note">
          G.A.R.T.H.'s Claude Code, Codex and API brains reach their APIs through billion-context-lite on this machine. Without elision it changes nothing they
          send and only measures. Applies as each brain process next starts; if bcl isn't answering, they connect directly.
        </p>
        <label className="row">
          <span>Elide stale tool output (bcl phase 2)</span>
          <input type="checkbox" checked={!!settings.bclElide} disabled={!settings.bcl} onChange={(e) => save({ bclElide: e.target.checked })} />
        </label>
        <p className="note">
          Over about 200K tokens, large tool output older than the last 12 exchanges is cut to its first lines in what G.A.R.T.H.'s Claude Code
          sends, the same way every time so the prompt cache keeps working. The originals stay on this machine, and G.A.R.T.H. reads them back
          with bcl_recall. Needs bcl on; applies as each Claude Code process next starts.
        </p>
        <label className="row">
          <span>Fold old exchanges into summaries (bcl phase 3)</span>
          <input type="checkbox" checked={!!settings.bclFold} disabled={!settings.bcl || !settings.bclElide} onChange={(e) => save({ bclFold: e.target.checked })} />
        </label>
        <p className="note">
          Over about 300K tokens, the oldest exchanges (never the last 12) are folded into short summaries, about 60K tokens at a time, and old
          screenshots in tool output become one-line notes. Summaries come only from the local model, so nothing new is folded while it is down,
          and if it fails a request goes unfolded; no paid model is used. Each fold stays the same once sent, and G.A.R.T.H. reopens the
          original turns, exactly as sent, and images with bcl_recall. Needs elision on; applies at once to the processes elision already
          covers.
        </p>
        <label className="row">
          <span>Share a channel's context across brains</span>
          <input type="checkbox" checked={settings.bclShare !== false} onChange={(e) => save({ bclShare: e.target.checked })} />
        </label>
        <p className="note">
          When a channel moves to another brain, the new one gets the channel's shared record: bcl's summaries of older parts and the recent
          messages word for word. Codex and the API brain get the same bcl key and bcl_recall as Claude Code, so their requests are elided and
          folded too (Codex then speaks HTTPS to bcl instead of a WebSocket). Off: a switch gets only the last 20 messages, as before.
        </p>
      </section>

      <PhoneNotifications settings={settings} save={save} />

      <Display />

      <section>
        <div className="sec">Credentials</div>
        <p className="note">Logins and cards the pilot can use without holding them.</p>
        <button className="btn" onClick={() => setCredentialsOpen(true)}>Open credentials</button>
        <AllowResets />
      </section>

      {error && <p className="err">{error}</p>}
    </div>
  );
}

/** Display options kept by this browser only, not HQ settings. */
function Display() {
  const on3d = useGraphMode((s) => s.on3d);
  const set3d = useGraphMode((s) => s.set3d);
  const xrOn = useXrMode((s) => s.on);
  const setXr = useXrMode((s) => s.setOn);
  return (
    <section>
      <div className="sec">Display</div>
      <label className="row">
        <span>3D graph (preview)</span>
        <input type="checkbox" checked={on3d} onChange={(e) => set3d(e.target.checked)} />
      </label>
      <p className="note">This browser only. Drag to orbit, pinch or scroll to zoom, click a point to focus its cloud. Off shows the usual graph.</p>
      <label className="row">
        <span>VR / mixed reality (experimental)</span>
        <input type="checkbox" checked={xrOn} onChange={(e) => setXr(e.target.checked)} />
      </label>
      <p className="note">This browser only. Shows an "Enter VR" button by the gear where WebXR is available (the Quest's browser, over https://). See docs/vr.md.</p>
    </section>
  );
}

const PUSH_HINT: Record<PushState, string> = {
  enabled: "This device gets phone notifications.",
  off: "Not enabled on this device yet. On the phone, open HQ over its HTTPS address (installed to the home screen works best) and press Enable.",
  blocked: "Notifications are blocked for this site. Allow them in the browser's site settings (lock icon → Permissions → Notifications), then press Enable.",
  unsupported: "This browser can't receive push notifications.",
  insecure: "Needs HTTPS: open HQ through its tailscale serve address (https://…ts.net), not http://.",
};
const PUSH_LABEL: Record<PushState, string> = { enabled: "On on this device", off: "Off on this device", blocked: "Blocked", unsupported: "Unsupported", insecure: "Needs HTTPS" };
const LEVEL_NAME: Record<PushLevel, string> = { error: "Errors", warn: "Warnings", decision: "Decisions", reminder: "Reminders", success: "Successes", info: "Info" };

/** Web Push to this device (the Pixel's installed HQ app): enable, test, and what gets pushed when. */
function PhoneNotifications({ settings, save }: { settings: SettingsT; save: (patch: Partial<Record<keyof SettingsT, unknown>>) => void }) {
  const [state, setState] = useState<PushState | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  const [quiet, setQuiet] = useState(settings.quietHours ?? { start: "22:00", end: "07:00" });
  useEffect(() => setQuiet(settings.quietHours ?? { start: "22:00", end: "07:00" }), [settings.quietHours?.start, settings.quietHours?.end]);

  useEffect(() => {
    // already enabled: make sure HQ still has this device (and its current key) without asking for anything
    pushState()
      .then((s) => (s === "enabled" ? enablePush(false) : s))
      .then(setState, () => setState("off"));
  }, []);

  const run = (fn: () => Promise<unknown>) => {
    setBusy(true);
    setMsg("");
    fn()
      .catch((e) => setMsg(e?.message ?? String(e)))
      .finally(() => setBusy(false));
  };
  const levels = settings.pushLevels ?? DEFAULT_PUSH_LEVELS;
  const toggleLevel = (l: PushLevel, on: boolean) => save({ pushLevels: PushLevel.options.filter((x) => (x === l ? on : levels.includes(x))) });
  const saveQuiet = (q: { start: string; end: string }) => q.start && q.end && save({ quietHours: q });

  return (
    <section className="push">
      <div className="sec">Phone notifications</div>
      <div className="push-state">
        <span className={`led ${state === "enabled" ? "online" : state === "blocked" || state === "insecure" ? "offline" : ""}`} />
        <span>{state ? PUSH_LABEL[state] : "Checking…"}</span>
      </div>
      {state && <p className="note">{PUSH_HINT[state]}</p>}
      <div className="push-actions">
        {state !== "enabled" ? (
          <button className="btn" disabled={busy || !state || state === "unsupported" || state === "insecure"} onClick={() => run(async () => setState(await enablePush()))}>
            Enable
          </button>
        ) : (
          <button className="btn" disabled={busy} onClick={() => run(async () => setState(await disablePush()))}>Turn off here</button>
        )}
        <button
          className="btn"
          disabled={busy}
          onClick={() => run(async () => {
            const { sent } = await testPush();
            setMsg(`Test sent to ${sent} device${sent === 1 ? "" : "s"}.`);
          })}
        >
          Send test
        </button>
      </div>
      {msg && <p className="note">{msg}</p>}
      <label className="row">
        <span>Push to phones</span>
        <input type="checkbox" checked={settings.pushEnabled !== false} onChange={(e) => save({ pushEnabled: e.target.checked })} />
      </label>
      <div className="push-levels">
        {PushLevel.options.map((l) => (
          <label key={l} className="chk">
            <input type="checkbox" checked={levels.includes(l)} disabled={settings.pushEnabled === false} onChange={(e) => toggleLevel(l, e.target.checked)} />
            {LEVEL_NAME[l]}
          </label>
        ))}
      </div>
      <label className="row">
        <span>Quiet hours</span>
        <input type="checkbox" checked={!!settings.quietHours} onChange={(e) => save({ quietHours: e.target.checked ? quiet : null })} />
      </label>
      {settings.quietHours && (
        <div className="push-quiet">
          <input type="time" value={quiet.start} onChange={(e) => setQuiet({ ...quiet, start: e.target.value })} onBlur={() => saveQuiet(quiet)} />
          <span>to</span>
          <input type="time" value={quiet.end} onChange={(e) => setQuiet({ ...quiet, end: e.target.value })} onBlur={() => saveQuiet(quiet)} />
        </div>
      )}
      <p className="note">Task failures count as errors. In quiet hours (HQ's local time) only errors and decisions come through. Tapping a notification opens HQ on its task, or on the inbox.</p>
    </section>
  );
}

async function preview(voice?: string) {
  const r = await fetch("/api/tts", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "Good evening. All systems are standing by.", ...(voice ? { voice } : {}) }),
  });
  if (!r.ok) return;
  const url = URL.createObjectURL(await r.blob());
  const a = new Audio(url);
  a.onended = () => URL.revokeObjectURL(url);
  a.play().catch(() => {});
}
