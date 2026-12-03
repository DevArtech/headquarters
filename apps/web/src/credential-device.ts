/**
 * The approving device's half of a card (docs/credentials.md). This browser makes an AES-GCM key it marks non-extractable and keeps
 * in IndexedDB, for this origin alone. Cards are sealed here before HQ sees them, and opened here when the operator taps Approve.
 *
 * What non-extractable means, and doesn't: no script can read the key's bytes, so they can't be copied off, but any script running on
 * this origin can ask the browser to use it. HQ serves this origin's scripts, so HQ's code is trusted here. On Android it's in Chrome's
 * storage for the site, not in the phone's secure hardware. Clear the site's data, and the card has to be entered again.
 */

const DB_NAME = "hq-credential-device";
const STORE = "device";

export const cardCryptoAvailable = () => window.isSecureContext && !!window.crypto?.subtle && "indexedDB" in window;

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(new Error("this browser's storage can't be opened"));
  });
}

function dbGet<T>(db: IDBDatabase, key: string): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    const req = db.transaction(STORE).objectStore(STORE).get(key);
    req.onsuccess = () => resolve(req.result as T | undefined);
    req.onerror = () => reject(new Error("this browser's storage can't be read"));
  });
}

function dbPut(db: IDBDatabase, key: string, value: unknown): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, "readwrite");
    tx.objectStore(STORE).put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(new Error("this browser's storage can't be written"));
  });
}

export interface Device {
  id: string;
  key: CryptoKey;
}

/** This browser's key and id, if it has them. */
export async function thisDevice(): Promise<Device | undefined> {
  const db = await openDb();
  try {
    const [id, key] = await Promise.all([dbGet<string>(db, "id"), dbGet<CryptoKey>(db, "key")]);
    return id && key ? { id, key } : undefined;
  } finally {
    db.close();
  }
}

/** This browser's key, made now if there's none. Asks the browser not to clear the storage it lives in, which it may decline. */
export async function ensureDevice(): Promise<{ device: Device; persisted: boolean }> {
  const persisted = (await navigator.storage?.persist?.().catch(() => false)) ?? false;
  const had = await thisDevice();
  if (had) return { device: had, persisted };
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  const id = crypto.randomUUID();
  const db = await openDb();
  try {
    await dbPut(db, "key", key);
    await dbPut(db, "id", id);
  } finally {
    db.close();
  }
  return { device: { id, key }, persisted };
}

export interface CardValues {
  number: string;
  expiry: string;
  code: string;
  postal?: string;
  cardholder?: string;
}

export interface CardShape {
  id: string;
  name: string;
  kind: "card";
  sites: string[];
  payHosts: string[];
}

/** The same bytes as boundTo in apps/hq/src/credentials.ts. If HQ's copy of any of this changes, the card won't open. */
const boundTo = (c: CardShape) => new TextEncoder().encode(JSON.stringify(["hq-credential-v1", c.id, c.name, c.kind, c.sites, c.payHosts]));

const toB64 = (bytes: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(bytes)));
const fromB64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

export async function sealCard(key: CryptoKey, shape: CardShape, values: CardValues): Promise<{ iv: string; data: string }> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: boundTo(shape) }, key, new TextEncoder().encode(JSON.stringify(values)));
  return { iv: toB64(iv), data: toB64(data) };
}

export async function openCard(key: CryptoKey, shape: CardShape, sealed: { iv: string; data: string }): Promise<CardValues> {
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromB64(sealed.iv), additionalData: boundTo(shape) }, key, fromB64(sealed.data));
  return JSON.parse(new TextDecoder().decode(plain)) as CardValues;
}

/** Exact hostnames, as HQ keeps them: lower case, sorted, no repeats. */
export const hostList = (text: string) => [...new Set(text.split(/[\s,]+/).map((h) => h.trim().toLowerCase()).filter(Boolean))].sort();

export function luhnOk(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return digits.length >= 12 && sum % 10 === 0;
}

function brandOf(digits: string) {
  if (/^4/.test(digits)) return "Visa";
  if (/^(5[1-5]|2[2-7])/.test(digits)) return "Mastercard";
  if (/^3[47]/.test(digits)) return "American Express";
  if (/^(6011|65)/.test(digits)) return "Discover";
  return "Card";
}

/** All that's ever shown of a card: its brand and last four. */
export const cardLabel = (digits: string) => `${brandOf(digits)} ····${digits.slice(-4)}`;

/** MM/YY from what's typed: 1230, 12/30 or 12/2030. */
export function normalExpiry(raw: string): string | undefined {
  const m = /^(\d{2})\s*\/?\s*(\d{2}|\d{4})$/.exec(raw.trim());
  if (!m || +m[1] < 1 || +m[1] > 12) return undefined;
  return `${m[1]}/${m[2].slice(-2)}`;
}
