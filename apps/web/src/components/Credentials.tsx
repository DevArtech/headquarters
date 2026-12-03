import { useEffect, useState, type FormEvent } from "react";
import { cardCryptoAvailable, cardLabel, ensureDevice, hostList, luhnOk, normalExpiry, sealCard, thisDevice } from "../credential-device";
import { pushState } from "../push";
import { CodeForm, makerWorldSignIn, useMakerWorldStatus } from "./MakerWorldPrompt";

/**
 * The private place to enter logins and cards. Values are typed here, go in one plain fetch to a cookie-only route (a login) or are
 * sealed in this browser first (a card), and aren't kept: not in the outbox, a URL or anything G.A.R.T.H. sees. Nothing ever comes
 * back: this screen can only show names, kinds, labels, sites and when each was last used.
 */

interface Item {
  name: string;
  kind: "login" | "card";
  label: string;
  sites: string[];
  payHosts: string[];
  device?: string;
  use?: "makerworld" | "gmail" | "paperless" | "jellyfin" | "budgeteer" | "budgeteer-write";
  lastUsedAt?: number;
}

interface AuditLine {
  at: number;
  credential: string;
  outcome: string;
  site?: string;
  device?: string;
  reason?: string;
}

const secretProps = { type: "password", autoComplete: "off", spellCheck: false, autoCapitalize: "off", autoCorrect: "off", "data-lpignore": "true", "data-1p-ignore": "true", "data-form-type": "other" } as const;
const plainProps = { autoComplete: "off", spellCheck: false, autoCapitalize: "off", autoCorrect: "off", "data-lpignore": "true", "data-1p-ignore": "true", "data-form-type": "other" } as const;

async function send(path: string, method: string, body?: unknown) {
  const r = await fetch(path, { method, cache: "no-store", ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) });
  const j = (await r.json().catch(() => ({}))) as { error?: string };
  if (!r.ok || j.error) throw new Error(j.error ?? "That didn't work.");
  return j;
}

const when = (t?: number) => (t ? new Date(t).toLocaleString() : "never");

export function CredentialsScreen({ onClose }: { onClose: () => void }) {
  const [items, setItems] = useState<Item[]>([]);
  const [audit, setAudit] = useState<AuditLine[]>([]);
  const [error, setError] = useState("");
  const [form, setForm] = useState<{ kind: "login" | "card"; replacing?: string } | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);

  const load = () =>
    fetch("/api/credentials", { cache: "no-store" })
      .then(async (r) => {
        const j = (await r.json()) as { credentials?: Item[]; audit?: AuditLine[]; error?: string };
        if (!r.ok) throw new Error(j.error ?? "Couldn't load them.");
        setItems(j.credentials ?? []);
        setAudit(j.audit ?? []);
      })
      .catch((e) => setError((e as Error).message));
  useEffect(() => void load(), []);

  const remove = async (name: string) => {
    setError("");
    setConfirming(null);
    await send(`/api/credentials/item/${encodeURIComponent(name)}`, "DELETE").catch((e) => setError((e as Error).message));
    void load();
  };

  return (
    <div className="settings credentials">
      <div className="h">Credentials</div>
      <p className="hint">Logins and cards the pilot can use without holding them. It can ask for a fill by name, on these sites only. Nothing here can ever be read back, by anyone, this screen included.</p>
      <button className="btn" onClick={onClose}>Back to settings</button>

      {items.length === 0 && <p className="note">None yet.</p>}
      {items.map((c) => (
        <section key={c.name} className="credential">
          <div className="credential-title"><b>{c.name}</b> <span className="note">{c.kind} · {c.label}{c.use === "makerworld" ? " · MakerWorld sign-in only" : c.use === "gmail" ? " · Gmail, read-only, Headquarters only" : c.use === "paperless" ? " · Paperless API token, Headquarters only" : c.use === "jellyfin" ? " · Jellyfin API key, Headquarters only" : c.use === "budgeteer" ? " · Budgeteer read token, Headquarters only" : c.use === "budgeteer-write" ? " · Budgeteer write token, Headquarters only" : ""}</span></div>
          <p className="note">Sites: {c.sites.join(", ")}{c.payHosts.length ? ` · Other hosts: ${c.payHosts.join(", ")}` : ""}</p>
          {c.device && <p className="note">Key held by: {c.device}</p>}
          <p className="note">Last used: {when(c.lastUsedAt)}</p>
          <div className="push-actions">
            <button className="btn" onClick={() => setForm({ kind: c.kind, replacing: c.name })}>Replace</button>
            {confirming === c.name
              ? <button className="btn" onClick={() => void remove(c.name)}>Delete for good</button>
              : <button className="btn" onClick={() => setConfirming(c.name)}>Delete</button>}
          </div>
        </section>
      ))}

      <section>
        <div className="push-actions">
          <button className="btn" onClick={() => setForm({ kind: "login" })}>Add a login</button>
          <button className="btn" onClick={() => setForm({ kind: "card" })}>Add a card</button>
        </div>
      </section>
      {form?.kind === "login" && <LoginForm key={form.replacing ?? "new-login"} replacing={form.replacing} onDone={() => (setForm(null), void load())} />}
      {form?.kind === "card" && <CardForm key={form.replacing ?? "new-card"} replacing={form.replacing} onDone={() => (setForm(null), void load())} />}
      {error && <p className="err">{error}</p>}

      <MakerWorldSection />
      <GmailSection />

      {audit.length > 0 && (
        <section>
          <div className="sec">Recent uses</div>
          {audit.slice(0, 20).map((a, i) => (
            <p className="note" key={i}>{new Date(a.at).toLocaleString()}: {a.credential}, {a.outcome}{a.site ? ` on ${a.site}` : ""}{a.device ? `, by ${a.device}` : ""}{a.reason ? ` (${a.reason})` : ""}</p>
          ))}
        </section>
      )}
    </div>
  );
}

/** Headquarters' own MakerWorld sign-in: its state, a code if Bambu asked for one, and Sign in now. Never a value. */
function MakerWorldSection() {
  const [status, setStatus, load] = useMakerWorldStatus();
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  if (!status) return null;
  const s = status.session;
  const start = async () => {
    setBusy(true);
    setMessage("");
    const r = await makerWorldSignIn({ start: true });
    setBusy(false);
    setMessage(r.message ?? r.error ?? "");
    if (r.status) setStatus(r.status);
    else load();
  };
  return (
    <section>
      <div className="sec">MakerWorld</div>
      <p className="note">
        Headquarters downloads MakerWorld 3MF files with your Bambu Lab account. Add it above as a login with "Used for" set to MakerWorld downloads: Headquarters signs in itself, and the pilot can't fill it.
      </p>
      <p className="note">Login: {status.login ? "saved" : "none yet"} · Session: {s ? `${s.source === "migrated" ? "imported token" : `signed in (${s.source})`} since ${when(s.obtainedAt)}${s.expiresAt ? `, until ${when(s.expiresAt)}` : ", end unknown"}` : "none"}</p>
      {status.lastCheck && <p className="note">Last check: {when(status.lastCheck.at)}, {status.lastCheck.note}</p>}
      {status.pending?.auto && <p className="note">Bambu emailed a code, and Headquarters is reading it from Gmail itself. If it can't find it within three minutes, it asks you here.</p>}
      {status.pending && <CodeForm pending={status.pending} onStatus={setStatus} />}
      {status.login && !status.pending && <div className="push-actions"><button className="btn" disabled={busy} onClick={() => void start()}>Sign in now</button></div>}
      {message && <p className="note">{message}</p>}
    </section>
  );
}

interface GmailStatus {
  login: boolean;
  lastCheck?: { at: number; ok: boolean | null; note: string };
}

/** Headquarters' own read-only Gmail: whether a login is saved, the last check, and Test connection. Never a value or a message. */
function GmailSection() {
  const [status, setStatus] = useState<GmailStatus | null>(null);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const load = () =>
    void fetch("/api/gmail/status", { cache: "no-store" })
      .then((r) => (r.ok ? (r.json() as Promise<GmailStatus>) : null))
      .then(setStatus, () => {});
  useEffect(load, []);
  if (!status) return null;
  const test = async () => {
    setBusy(true);
    setMessage("");
    const r = await fetch("/api/gmail/test", { method: "POST", cache: "no-store" });
    const j = (await r.json().catch(() => ({}))) as { message?: string; error?: string; status?: GmailStatus };
    setBusy(false);
    setMessage(j.message ?? j.error ?? "That didn't work.");
    if (j.status) setStatus(j.status);
    else load();
  };
  return (
    <section>
      <div className="sec">Gmail</div>
      <p className="note">
        Headquarters reads your Gmail, and never changes it: it fetches Bambu Lab's sign-in codes for MakerWorld itself, and G.A.R.T.H. can search and read your mail when you ask. Turn on 2-Step Verification for your Google account, make an app password at myaccount.google.com/apppasswords, and add it above as a login with "Used for" set to Gmail (read-only). An app password reads your whole mailbox; revoke it there at any time.
      </p>
      <p className="note">Login: {status.login ? "saved" : "none yet"}{status.lastCheck ? ` · Last check: ${when(status.lastCheck.at)}, ${status.lastCheck.ok === false ? "failed: " : ""}${status.lastCheck.note}` : ""}</p>
      {status.login && <div className="push-actions"><button className="btn" disabled={busy} onClick={() => void test()}>{busy ? "Testing…" : "Test connection"}</button></div>}
      {message && <p className="note">{message}</p>}
    </section>
  );
}

const MAKERWORLD_SITES = "bambulab.com, makerworld.com";
const GMAIL_SITES = "imap.gmail.com";
const PAPERLESS_SITES = "paperless, paperless.tailnet-example.ts.net";
const BUDGETEER_SITES = "budgeteer, budgeteer.tailnet-example.ts.net";

type LoginUse = "" | "makerworld" | "gmail" | "paperless" | "budgeteer" | "budgeteer-write";
const LOGIN_USES: { value: LoginUse; title: string; detail: string; words: string }[] = [
  { value: "", title: "Website login for the pilot", detail: "The pilot fills it on the sites you list, and nowhere else.", words: "pilot website site browser fill order shop" },
  { value: "makerworld", title: "MakerWorld downloads", detail: `Your Bambu Lab account. Headquarters signs in with it itself, on ${MAKERWORLD_SITES}; the pilot can't fill it anywhere.`, words: "makerworld bambu lab printer 3mf print download" },
  { value: "gmail", title: "Gmail (read-only)", detail: "Your Gmail address and a Google app password. Headquarters reads mail with it itself over IMAP, and never sends, deletes or marks anything; the pilot can't fill it anywhere.", words: "gmail google email mail imap inbox read" },
  { value: "paperless", title: "Paperless documents", detail: "Username garth and the API token of G.A.R.T.H.'s Paperless account (scripts/paperless-setup.sh makes one and saves it here itself). Headquarters sends it only to Paperless on the tailnet; the pilot can't fill it anywhere.", words: "paperless documents bills receipts archive scan token" },
  { value: "budgeteer", title: "Budgeteer budget (read)", detail: "A Read token from Budgeteer (Settings → API tokens; scripts/budgeteer-setup.sh saves it too). G.A.R.T.H. reads your budget with it; Headquarters sends it only to Budgeteer on the tailnet, and the pilot can't fill it anywhere. Username: anything, such as garth.", words: "budgeteer budget money spending bills transactions token read" },
  { value: "budgeteer-write", title: "Budgeteer budget (write)", detail: "A Read and write token from Budgeteer. G.A.R.T.H. uses it only for a change you ask for: filing a transaction, marking a bill, resolving a review item, starting a sync. Prefer scripts/budgeteer-setup.sh, which also checks its scope. Username: anything, such as garth.", words: "budgeteer budget money bills categorize write token" },
];

/** A dropdown of what a login is for, with a search box: type to narrow the list, click or press Enter to choose. */
function UsePicker({ value, onChange }: { value: LoginUse; onChange: (v: LoginUse) => void }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [hi, setHi] = useState(0);
  const current = LOGIN_USES.find((u) => u.value === value) ?? LOGIN_USES[0];
  const q = query.trim().toLowerCase();
  const shown = q ? LOGIN_USES.filter((u) => `${u.title} ${u.words}`.toLowerCase().includes(q)) : LOGIN_USES;
  const pick = (u: (typeof LOGIN_USES)[number]) => { onChange(u.value); setOpen(false); setQuery(""); setHi(0); };
  return (
    <div className="use-picker">
      <span className="use-picker-label">Used for</span>
      <button type="button" className="use-picker-current" aria-haspopup="listbox" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <b>{current.title}</b><span className="use-picker-caret">{open ? "▴" : "▾"}</span>
      </button>
      {open && (
        <div className="use-picker-menu">
          <input
            autoFocus
            className="use-picker-search"
            placeholder="Search uses"
            value={query}
            onChange={(e) => { setQuery(e.target.value); setHi(0); }}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown") { e.preventDefault(); setHi((h) => Math.min(h + 1, shown.length - 1)); }
              else if (e.key === "ArrowUp") { e.preventDefault(); setHi((h) => Math.max(h - 1, 0)); }
              else if (e.key === "Enter") { e.preventDefault(); if (shown[hi]) pick(shown[hi]); }
              else if (e.key === "Escape") { e.preventDefault(); setOpen(false); setQuery(""); }
            }}
          />
          <ul role="listbox">
            {shown.map((u, i) => (
              <li key={u.value || "pilot"} role="option" aria-selected={u.value === value} className={`${i === hi ? "hi" : ""} ${u.value === value ? "on" : ""}`}
                onMouseEnter={() => setHi(i)} onMouseDown={(e) => { e.preventDefault(); pick(u); }}>
                <b>{u.title}</b><span>{u.detail}</span>
              </li>
            ))}
            {shown.length === 0 && <li className="none">No match</li>}
          </ul>
        </div>
      )}
      <span className="use-picker-detail">{current.detail}</span>
    </div>
  );
}

function LoginForm({ replacing, onDone }: { replacing?: string; onDone: () => void }) {
  const [name, setName] = useState(replacing ?? "");
  const [use, setUse] = useState<LoginUse>("");
  const makerworld = use === "makerworld";
  const [label, setLabel] = useState("");
  const [sites, setSites] = useState("");
  const [payHosts, setPayHosts] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      await send("/api/credentials/login", "POST", use
        ? { name: name.trim(), label, sites: hostList(use === "gmail" ? GMAIL_SITES : use === "paperless" ? PAPERLESS_SITES : use === "budgeteer" || use === "budgeteer-write" ? BUDGETEER_SITES : MAKERWORLD_SITES), payHosts: [], username, password, use, replace: !!replacing }
        : { name: name.trim(), label, sites: hostList(sites), payHosts: hostList(payHosts), username, password, replace: !!replacing });
      setUsername("");
      setPassword("");
      onDone();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="credential-form" onSubmit={(e) => void submit(e)} autoComplete="off">
      <div className="sec">{replacing ? `Replace ${replacing}` : "New login"}</div>
      <label><span>Name</span><input {...plainProps} value={name} disabled={!!replacing} onChange={(e) => setName(e.target.value)} required /></label>
      <label><span>Label (optional, not secret)</span><input {...plainProps} value={label} onChange={(e) => setLabel(e.target.value)} /></label>
      <UsePicker value={use} onChange={setUse} />
      {!use && <>
        <label><span>Sites, as exact hostnames</span><input {...plainProps} value={sites} placeholder="shop.example.com" onChange={(e) => setSites(e.target.value)} required /></label>
        <label><span>Other hosts its fields may be in (optional)</span><input {...plainProps} value={payHosts} onChange={(e) => setPayHosts(e.target.value)} /></label>
      </>}
      <label><span>{makerworld ? "Bambu Lab account email" : use === "gmail" ? "Gmail address" : "Username"}</span><input {...secretProps} value={username} onChange={(e) => setUsername(e.target.value)} required /></label>
      <label><span>{use === "gmail" ? "App password (16 letters, spaces are fine)" : use === "paperless" ? "API token (40 hex digits)" : use === "budgeteer" || use === "budgeteer-write" ? "API token (bgt_…)" : "Password"}</span><input {...secretProps} value={password} onChange={(e) => setPassword(e.target.value)} required /></label>
      {use === "gmail" && <p className="note">Not your Google password: make an app password at myaccount.google.com/apppasswords (it needs 2-Step Verification on). After saving, press Test connection under Gmail.</p>}
      <p className="note">Encrypted on Headquarters, with its key kept in another file, and filled with no tap from you. Any program running as this PC's user could still read both files, and a pilot turned against you could read it in the browser once filled. Use a password you can change.</p>
      {error && <p className="err">{error}</p>}
      <button className="btn" disabled={busy}>{replacing ? "Replace" : "Save"}</button>
    </form>
  );
}

function CardForm({ replacing, onDone }: { replacing?: string; onDone: () => void }) {
  const [name, setName] = useState(replacing ?? "");
  const [sites, setSites] = useState("");
  const [payHosts, setPayHosts] = useState("");
  const [number, setNumber] = useState("");
  const [expiry, setExpiry] = useState("");
  const [code, setCode] = useState("");
  const [postal, setPostal] = useState("");
  const [cardholder, setCardholder] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [buzzes, setBuzzes] = useState(true);
  const [hasKey, setHasKey] = useState<boolean | null>(null);
  const usable = cardCryptoAvailable();

  useEffect(() => {
    if (!usable) return;
    void pushState().then((s) => setBuzzes(s === "enabled"), () => setBuzzes(false));
    void thisDevice().then((d) => setHasKey(!!d), () => setHasKey(false));
  }, [usable]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      const digits = number.replace(/[\s-]/g, "");
      if (!/^\d{12,19}$/.test(digits) || !luhnOk(digits)) throw new Error("That isn't a valid card number.");
      const exp = normalExpiry(expiry);
      if (!exp) throw new Error("The expiry needs to be MM/YY.");
      if (!/^\d{3,4}$/.test(code)) throw new Error("The security code is 3 or 4 digits.");
      const { device } = await ensureDevice();
      const shape = { id: crypto.randomUUID(), name: name.trim(), kind: "card" as const, sites: hostList(sites), payHosts: hostList(payHosts) };
      const values = { number: digits, expiry: exp, code, ...(postal.trim() ? { postal: postal.trim() } : {}), ...(cardholder.trim() ? { cardholder: cardholder.trim() } : {}) };
      const sealed = await sealCard(device.key, shape, values);
      await send("/api/credentials/card", "POST", { ...shape, label: cardLabel(digits), parts: Object.keys(values), deviceId: device.id, sealed, replace: !!replacing });
      setNumber("");
      setExpiry("");
      setCode("");
      setPostal("");
      setCardholder("");
      onDone();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  if (!usable) return <p className="err">Cards need the browser's secure storage, which only works over HTTPS. Open Headquarters at its https:// address, on the phone that will approve them.</p>;

  return (
    <form className="credential-form" onSubmit={(e) => void submit(e)} autoComplete="off">
      <div className="sec">{replacing ? `Replace ${replacing}` : "New card"}</div>
      <p className="warn-box">
        Headquarters can't read this card: only this browser holds its key, and each use needs your tap here. Once you approve, the card sits in the session's browser, where a pilot turned against you could read it from a shell, which is made harder but not impossible, so use a virtual card with a spending limit.
      </p>
      <p className="note">Enter it on the device that will approve it: {hasKey ? "this browser already has a key." : "this browser will make its key now."} If this browser's data is cleared, the card can't be opened, and you enter it again.</p>
      {!buzzes && <p className="err">This device isn't getting notifications, so a request won't buzz here. Turn them on under Phone notifications.</p>}
      <label><span>Name</span><input {...plainProps} value={name} disabled={!!replacing} onChange={(e) => setName(e.target.value)} required /></label>
      <label><span>Sites, as exact hostnames</span><input {...plainProps} value={sites} placeholder="delivery.zipthruordering.com" onChange={(e) => setSites(e.target.value)} required /></label>
      <label><span>Payment box hosts</span><input {...plainProps} value={payHosts} placeholder="hpc.freedompay.com" onChange={(e) => setPayHosts(e.target.value)} /></label>
      <label><span>Card number</span><input {...secretProps} inputMode="numeric" value={number} onChange={(e) => setNumber(e.target.value)} required /></label>
      <label><span>Expiry, MM/YY</span><input {...secretProps} value={expiry} onChange={(e) => setExpiry(e.target.value)} required /></label>
      <label><span>Security code</span><input {...secretProps} inputMode="numeric" value={code} onChange={(e) => setCode(e.target.value)} required /></label>
      <label><span>Postal code</span><input {...secretProps} value={postal} onChange={(e) => setPostal(e.target.value)} /></label>
      <label><span>Cardholder, if the site asks</span><input {...secretProps} value={cardholder} onChange={(e) => setCardholder(e.target.value)} /></label>
      {error && <p className="err">{error}</p>}
      <button className="btn" disabled={busy}>{replacing ? "Replace" : "Seal and save"}</button>
    </form>
  );
}
