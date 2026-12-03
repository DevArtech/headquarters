import { useRef, useState } from "react";
import { USAGE_SERVICE_NAME, type ResetOutcome, type UsageAccount } from "@hq/protocol";
import { accountName, burnWarning, newAttemptKey, outcomeText, resetPanel, windowFigures } from "./reset-burn";

/** A second tap of a double tap lands sooner than this: it must not count as the confirmation. */
const CONFIRM_DELAY_MS = 400;

type Local = { outcome?: ResetOutcome; text?: string; at: number };

/**
 * Reset credits in the usage popup: the quantity, and burning one. It can't be undone, so a tap only opens a confirmation
 * here on the page. A confirmation makes one key, kept for any retry of that attempt and dropped once it has an answer.
 * HQ holds the rest (usage-resets.ts), so this stays right across a reload or another device.
 */
export function ResetBurn({ account: a, pinned, now }: { account: UsageAccount; pinned: boolean; now: number }) {
  const [confirming, setConfirming] = useState(false);
  const [sending, setSending] = useState(false);
  const [local, setLocal] = useState<Local | null>(null);
  const key = useRef<string | null>(null);
  const inFlight = useRef(false);
  const openedAt = useRef(0);

  const panel = resetPanel(a);
  if (!panel) return null;
  const r = a.resets!;
  const busy = sending || panel.burning;
  const shown = local && (!r.last || local.at >= r.last.at) ? local : r.last ? { outcome: r.last.outcome, text: r.last.reason, at: r.last.at } : null;
  const unknownHere = local?.outcome === "unknown" && shown === local;
  const canRetry = panel.canRetry || (unknownHere && !busy);

  const send = async () => {
    if (inFlight.current) return; // state hasn't caught up with a fast second tap yet
    inFlight.current = true;
    const idempotencyKey = (key.current ??= newAttemptKey());
    setConfirming(false);
    setSending(true);
    setLocal(null);
    const outpost = r.outposts.find((o) => o.online)?.id;
    try {
      const res = await fetch("/api/usage/resets/burn", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ account: a.key, ...(outpost ? { outpost } : {}), idempotencyKey }),
      });
      const body = (await res.json().catch(() => null)) as { outcome?: ResetOutcome; reason?: string; error?: string } | null;
      if (res.ok && body?.outcome) {
        setLocal({ outcome: body.outcome, text: body.reason, at: Date.now() });
        if (body.outcome !== "unknown") key.current = null;
      } else if (res.status >= 400 && res.status < 500) {
        // HQ refused it before anything was sent
        setLocal({ text: `Not sent: ${body?.error ?? "HQ refused it"}. No credit was used.`, at: Date.now() });
        key.current = null;
      } else setLocal({ outcome: "unknown", text: "No clear answer from HQ.", at: Date.now() });
    } catch {
      setLocal({ outcome: "unknown", text: "The connection to HQ dropped.", at: Date.now() });
    } finally {
      inFlight.current = false;
      setSending(false);
    }
  };

  const open = () => {
    key.current = null; // this confirmation is a new attempt
    setLocal(null);
    openedAt.current = Date.now();
    setConfirming(true);
  };
  const warning = burnWarning(a, now);

  return (
    <div className="usage-resets">
      {panel.quantity && <div className="usage-resets-n">{panel.quantity}</div>}
      {panel.quantity && r.title && <small>each one: {r.title}</small>}
      {panel.quantity && r.nextExpiresAt && r.nextExpiresAt > now && <small>next expires {new Date(r.nextExpiresAt).toLocaleDateString([], { month: "short", day: "numeric" })}</small>}
      {panel.blocked && <small>{panel.blocked}</small>}
      {busy && <small role="status">Burning a reset…</small>}
      {!busy && shown && (
        <div className={`usage-resets-result ${shown.outcome ?? "refused"}`} role="status">
          {shown.outcome && outcomeText(shown.outcome)}
          {shown.text && <small>{shown.text}</small>}
        </div>
      )}
      {pinned && !busy && canRetry && (
        <>
          <small>Retrying uses the same key, so it can't burn a second credit: it finishes this attempt or confirms it already went through.</small>
          <button type="button" className="usage-resets-btn" onClick={send}>Retry with the same key</button>
        </>
      )}
      {pinned && !busy && !canRetry && panel.canBurn && !confirming && (
        <>
          <button type="button" className="usage-resets-btn" onClick={open}>Burn a reset</button>
          {a.service === "codex" && <AllowResets />}
        </>
      )}
      {pinned && !busy && !canRetry && panel.canBurn && confirming && (
        <div className="usage-resets-confirm">
          <b>Burn one reset on {accountName(a)}? This can't be undone.</b>
          <small>Would reset: {r.title ?? `whichever limits ${USAGE_SERVICE_NAME[a.service]} chooses`}</small>
          <small>Now: {windowFigures(a, now).join(" · ") || "no figures"}</small>
          {warning && <div className="usage-resets-warn">{warning}</div>}
          <div className="usage-resets-actions">
            <button type="button" className="usage-resets-btn ghost" onClick={() => setConfirming(false)}>Cancel</button>
            <button type="button" className="usage-resets-btn danger" onClick={() => {
              if (Date.now() - openedAt.current >= CONFIRM_DELAY_MS) void send();
            }}>Yes, burn it</button>
          </div>
        </div>
      )}
      {!pinned && (panel.canBurn || panel.canRetry) && <small>Click the arc to keep this open and use it.</small>}
    </div>
  );
}

/** The operator's say-so for G.A.R.T.H. to use two Codex resets by itself, for a day. The server keeps the last one whatever this says. */
export function AllowResets() {
  const [state, setState] = useState<"idle" | "on" | "off" | "failed">("idle");
  const set = (count: number) =>
    void fetch("/api/usage/resets/allow", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ count, hours: 24 }) })
      .then((r) => setState(!r.ok ? "failed" : count ? "on" : "off"))
      .catch(() => setState("failed"));
  if (state === "on") return <button type="button" className="usage-resets-btn ghost" onClick={() => set(0)}>G.A.R.T.H. may use 2 for 24 h. Take it back</button>;
  return <button type="button" className="usage-resets-btn ghost" onClick={() => set(2)}>{state === "failed" ? "That failed. Try again" : "Let G.A.R.T.H. use 2 (keeps the last)"}</button>;
}
