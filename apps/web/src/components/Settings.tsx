import { useEffect, useRef, useState } from "react";
import { BRAIN_NAME, DEFAULT_PUSH_LEVELS, PushLevel, type Settings as SettingsT } from "@hq/protocol";
import { disablePush, enablePush, pushState, testPush, type PushState } from "../push";
import { post, useStore } from "../store";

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

      <PhoneNotifications settings={settings} save={save} />

      {error && <p className="err">{error}</p>}
    </div>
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
