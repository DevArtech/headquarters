import { useEffect, useState } from "react";
import { cardCryptoAvailable, openCard, thisDevice, type CardShape } from "../credential-device";

/**
 * A card use waiting for the operator's tap. Asks only the cookie-only routes, so a page signed in any other way sees nothing. Approve
 * runs in this page, on the operator's click: the sealed card comes from HQ, opens here, and the values go back in one request for one
 * fill. There's no other way to approve: nothing here is a decision a brain could answer.
 */

interface Waiting {
  id: string;
  name: string;
  label: string;
  site: string;
  frames: string[];
  page: string;
  amount?: string;
  /** Read by HQ from the browser, never from the pilot. The page can say anything, so it's shown as the page's word. */
  items?: Array<{ name: string; qty?: number; price?: string; options?: string[] }>;
  itemsFrom?: string;
  subtotal?: string;
  tax?: string;
  tip?: string;
  itemsWarning?: string;
  expiresAt: number;
  device?: { id: string; label: string };
}

const POLL_MS = 4000;

export function CardApprovals() {
  const [waiting, setWaiting] = useState<Waiting[]>([]);

  useEffect(() => {
    let stopped = false;
    const check = () => {
      if (stopped || document.visibilityState !== "visible") return;
      void fetch("/api/credentials/approvals", { cache: "no-store" })
        .then((r) => (r.ok ? (r.json() as Promise<{ approvals: Waiting[] }>) : { approvals: [] }))
        .then((j) => !stopped && setWaiting(j.approvals), () => {});
    };
    check();
    const timer = setInterval(check, POLL_MS);
    document.addEventListener("visibilitychange", check);
    window.addEventListener("focus", check);
    return () => {
      stopped = true;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", check);
      window.removeEventListener("focus", check);
    };
  }, []);

  if (!waiting.length) return null;
  return (
    <div className="card-approvals" role="dialog" aria-label="Card approval">
      {waiting.map((w) => <Request key={w.id} w={w} onGone={() => setWaiting((all) => all.filter((x) => x.id !== w.id))} />)}
    </div>
  );
}

/** What's being paid for, as the page lists it, with the page's total in bold. */
function Order({ w }: { w: Waiting }) {
  const items = w.items ?? [];
  const figures = [["Subtotal", w.subtotal], ["Tax", w.tax], ["Tip", w.tip]].filter((f): f is [string, string] => !!f[1]);
  return (
    <div className="card-order">
      <div className="card-order-head">Order <span className="note">{items.length ? `unverified: as ${w.itemsFrom ?? "the page"} lists it` : ""}</span></div>
      {items.length ? (
        <ul>
          {items.map((it, i) => (
            <li key={i}>
              <span className="card-order-name">{it.qty && it.qty > 1 ? `${it.qty} × ` : ""}{it.name}</span>
              <span className="card-order-price">{it.price ?? ""}</span>
              {it.options?.length ? <span className="card-order-options">{it.options.join(", ")}</span> : null}
            </li>
          ))}
        </ul>
      ) : (
        <p className="err">Couldn't read the items from the page.</p>
      )}
      {w.itemsWarning && <p className="err">⚠ {w.itemsWarning}</p>}
      {figures.map(([label, value]) => (
        <div key={label} className="card-order-figure"><span>{label}</span><span>{value}</span></div>
      ))}
      <div className="card-order-total">
        <span>Total</span>
        <span>{w.amount ?? "not shown"}</span>
      </div>
      <span className="note">{w.amount ? "unverified: as the page says" : "The page shows no total that could be read."}</span>
    </div>
  );
}

function Request({ w, onGone }: { w: Waiting; onGone: () => void }) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [canApprove, setCanApprove] = useState<boolean | null>(null);
  const [left, setLeft] = useState(() => Math.max(0, Math.round((w.expiresAt - Date.now()) / 1000)));
  const [deviceId, setDeviceId] = useState<string | undefined>();

  useEffect(() => {
    const t = setInterval(() => {
      const s = Math.round((w.expiresAt - Date.now()) / 1000);
      setLeft(Math.max(0, s));
      if (s <= 0) onGone();
    }, 1000);
    return () => clearInterval(t);
  }, [w.expiresAt, onGone]);

  useEffect(() => {
    if (!cardCryptoAvailable()) return setCanApprove(false);
    void thisDevice().then((d) => {
      setDeviceId(d?.id);
      setCanApprove(!!d && d.id === w.device?.id);
    }, () => setCanApprove(false));
  }, [w.device?.id]);

  const finish = async (path: string, body: object) => {
    const r = await fetch(`/api/credentials/approvals/${w.id}/${path}`, { method: "POST", cache: "no-store", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return (await r.json().catch(() => ({ ok: false }))) as { ok: boolean; reason?: string };
  };

  const approve = async () => {
    setBusy(true);
    setMessage("");
    try {
      const device = await thisDevice();
      if (!device) throw new Error("This browser holds no key. Enter the card again on this device.");
      const r = await fetch(`/api/credentials/approvals/${w.id}/sealed`, { cache: "no-store" });
      if (!r.ok) throw new Error("This request has expired or has already been answered.");
      const record = (await r.json()) as CardShape & { sealed: { iv: string; data: string } };
      // HQ says where this is going. Those hosts must be among the ones the operator sealed the card to, which the seal itself proves
      const allowed = [...record.sites, ...record.payHosts];
      if (!record.sites.includes(w.site) || !w.frames.every((h) => allowed.includes(h))) throw new Error("This isn't one of the sites you allowed this card on, so it wasn't opened.");
      let values;
      try {
        values = await openCard(device.key, record, record.sealed);
      } catch {
        throw new Error("This card won't open here. Either this device's key is gone or its record was altered: deny this, and enter the card again.");
      }
      const result = await finish("approve", { deviceId: device.id, values });
      if (!result.ok) throw new Error(result.reason ?? "It wasn't filled.");
      onGone();
    } catch (e) {
      setMessage((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const deny = async () => {
    setBusy(true);
    await finish("deny", { deviceId }).catch(() => {});
    onGone();
  };

  return (
    <div className="card-approval">
      <div className="sec">Approve a card use?</div>
      <dl>
        <dt>Site</dt><dd>{w.site}</dd>
        {w.frames.length > 0 && <><dt>Card box on</dt><dd>{w.frames.join(", ")}</dd></>}
        <dt>Page</dt><dd className="wrap">{w.page}</dd>
      </dl>
      <Order w={w} />
      <dl>
        <dt>Card</dt><dd>{w.label} ({w.name})</dd>
      </dl>
      <p className="note">Good for this one fill, for {left} more seconds. The items and amounts are whatever the page shows, and could be wrong.</p>
      {canApprove === false && <p className="err">{w.device ? `Only ${w.device.label} holds this card's key, so it has to be approved there.` : "This browser can't approve it."}</p>}
      {message && <p className="err">{message}</p>}
      <div className="push-actions">
        <button className="btn approve" disabled={busy || !canApprove} onClick={() => void approve()}>Approve</button>
        <button className="btn" disabled={busy} onClick={() => void deny()}>Deny</button>
      </div>
    </div>
  );
}
