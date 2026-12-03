import { useEffect, useState, type FormEvent } from "react";

/**
 * Bambu asked for a sign-in code (emailed, or from an authenticator app) while Headquarters was signing in to MakerWorld. The
 * operator types it here and it goes in one fetch to a cookie-only route, straight to HQ's sign-in (makerworld.ts): never to
 * G.A.R.T.H., the outbox or a URL. Nothing about the session comes back but its state.
 */

export interface MakerWorldStatus {
  login: boolean;
  session: null | { source: string; obtainedAt: number; expiresAt?: number };
  pending: null | { kind: "email" | "tfa"; askedAt: number; expiresAt: number; auto?: boolean };
  lastCheck?: { at: number; ok: boolean | null; note: string };
}

const POLL_MS = 10_000;

export async function makerWorldSignIn(body: { code: string } | { start: true }) {
  const r = await fetch("/api/makerworld/signin", { method: "POST", cache: "no-store", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return (await r.json().catch(() => ({ ok: false, message: "That didn't work." }))) as { ok: boolean; message?: string; error?: string; status?: MakerWorldStatus };
}

export function useMakerWorldStatus(poll = true) {
  const [status, setStatus] = useState<MakerWorldStatus | null>(null);
  const load = () =>
    void fetch("/api/makerworld/signin", { cache: "no-store" })
      .then((r) => (r.ok ? (r.json() as Promise<MakerWorldStatus>) : null))
      .then(setStatus, () => {});
  useEffect(() => {
    load();
    if (!poll) return;
    const check = () => document.visibilityState === "visible" && load();
    const timer = setInterval(check, POLL_MS);
    document.addEventListener("visibilitychange", check);
    window.addEventListener("focus", check);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", check);
      window.removeEventListener("focus", check);
    };
  }, [poll]);
  return [status, setStatus, load] as const;
}

/** Over everything, on any signed-in page, while a code is wanted. */
export function MakerWorldPrompt() {
  const [status, setStatus] = useMakerWorldStatus();
  const [hidden, setHidden] = useState<number | null>(null);
  // auto: Headquarters is reading the code from Gmail itself, and asks here only if that fails
  if (!status?.pending || status.pending.auto || hidden === status.pending.askedAt) return null;
  return (
    <div className="card-approvals" role="dialog" aria-label="MakerWorld sign-in code">
      <CodeForm pending={status.pending} onStatus={setStatus} onLater={() => setHidden(status.pending!.askedAt)} />
    </div>
  );
}

export function CodeForm({ pending, onStatus, onLater }: { pending: NonNullable<MakerWorldStatus["pending"]>; onStatus: (s: MakerWorldStatus) => void; onLater?: () => void }) {
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setMessage("");
    const r = await makerWorldSignIn({ code });
    setCode("");
    setBusy(false);
    setMessage(r.message ?? r.error ?? "");
    if (r.status) onStatus(r.status);
  };
  return (
    <form className="card-approval" onSubmit={(e) => void submit(e)} autoComplete="off">
      <div className="sec">MakerWorld sign-in code</div>
      <p className="note">
        {pending.kind === "email"
          ? "Bambu Lab emailed you a code so that Headquarters can sign in to MakerWorld. Type it here. It goes to Headquarters only, never to G.A.R.T.H."
          : "Bambu Lab wants the code from your authenticator app so that Headquarters can sign in to MakerWorld. It goes to Headquarters only, never to G.A.R.T.H."}
      </p>
      <input className="mw-code" inputMode="numeric" autoComplete="one-time-code" spellCheck={false} value={code} onChange={(e) => setCode(e.target.value)} placeholder="123456" aria-label="Code" required />
      <p className="note">Waiting until {new Date(pending.expiresAt).toLocaleTimeString()}.</p>
      {message && <p className="err">{message}</p>}
      <div className="push-actions">
        <button className="btn approve" disabled={busy || !code.trim()}>Sign in</button>
        {onLater && <button type="button" className="btn" onClick={onLater}>Later</button>}
      </div>
    </form>
  );
}
