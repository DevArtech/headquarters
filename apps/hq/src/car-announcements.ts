/**
 * What G.A.R.T.H. has asked the car app to say unprompted (car_say), and what HQ knows of where the car is. No I/O and no
 * clock of its own, so every rule here can be tested with a fake one; car.ts does the wiring.
 *
 * An announcement is text and nothing else. Playing one starts no turn and does nothing else: the only thing the app can
 * send back is how it ended.
 */
export type AnnouncementOutcome = "played" | "interrupted" | "notified";
export type AnnouncementState = AnnouncementOutcome | "queued" | "expired";
export interface CarAnnouncement {
  id: number;
  text: string;
  at: number;
  expires: number;
  sent?: boolean; // the app has been handed it
  outcome?: AnnouncementOutcome;
  told?: boolean; // the Car channel's brain has been told how it ended
}

/** What car_say found, and what G.A.R.T.H.'s prompt acts on. */
export type CarDelivery = "spoken-queued" | "in-car-panel-closed" | "not-in-car";

export const MAX_ANNOUNCEMENT_TEXT = 400;
export const DEFAULT_TTL_MS = 15 * 60_000; // a reminder an hour late is worse than none
export const MAX_TTL_MS = 60 * 60_000;
export const MIN_TTL_MS = 60_000;
const MAX_KEPT = 20;
const KEEP_MS = 60 * 60_000; // how long car_status can still say how one ended
/** The app says it's alive every 30 s or so. A stream with no word for longer may be a dead connection HQ hasn't noticed. */
export const ALIVE_MS = 90_000;
/** The app reports every 2 minutes in the car. Older or missing means not in the car, so a lost signal never causes a call. */
export const PRESENCE_MS = 5 * 60_000;

export class CarAnnouncements {
  /** Works on this array in place, so it can be the one that's saved. */
  constructor(private readonly list: CarAnnouncement[], private readonly changed: () => void = () => {}) {}

  /** The same words still waiting are the same announcement: a turn retried after an interrupted tool call says it once. */
  add(text: string, ttlMs: number, now: number): CarAnnouncement {
    this.sweep(now);
    const waiting = this.list.find((a) => a.text === text && !a.outcome && a.expires > now);
    if (waiting) return waiting;
    // ids only rise, across restarts too, or an app that had seen a later one would ignore this one
    const id = Math.max(now, (this.list.at(-1)?.id ?? 0) + 1);
    const a: CarAnnouncement = { id, text, at: now, expires: now + ttlMs };
    this.list.push(a);
    this.trim();
    this.changed();
    return a;
  }

  /** Those still to be said, after `since`: what a reconnecting app is owed. */
  waiting(since: number, now: number): CarAnnouncement[] {
    return this.list.filter((a) => a.id > since && !a.outcome && a.expires > now);
  }

  markSent(id: number) {
    const a = this.list.find((x) => x.id === id);
    if (a && !a.sent) {
      a.sent = true;
      this.changed();
    }
  }

  /** The app says how one ended. Only the first answer counts. Null if there's no such announcement. */
  resolve(id: number, outcome: AnnouncementOutcome): { announcement: CarAnnouncement; first: boolean } | null {
    const a = this.list.find((x) => x.id === id);
    if (!a) return null;
    if (a.outcome) return { announcement: a, first: false };
    a.outcome = outcome;
    this.changed();
    return { announcement: a, first: true };
  }

  /**
   * What the next car turn should know: those that ended and haven't been mentioned, which are then counted as told, and
   * those the app holds but hasn't finished. Only the first kind can have come between a read-back and a yes.
   */
  forNextTurn(now: number): { ended: CarAnnouncement[]; pending: CarAnnouncement[] } {
    const ended = this.list.filter((a) => a.outcome && !a.told);
    for (const a of ended) a.told = true;
    if (ended.length) this.changed();
    return { ended: ended.slice(-5), pending: this.list.filter((a) => a.sent && !a.outcome && a.expires > now).slice(-5) };
  }

  stateOf(a: CarAnnouncement, now: number): AnnouncementState {
    return a.outcome ?? (a.expires > now ? "queued" : "expired");
  }

  recent(now: number) {
    this.sweep(now);
    return this.list.slice(-5).map((a) => ({ id: a.id, text: a.text, state: this.stateOf(a, now) }));
  }

  clear() {
    if (!this.list.length) return;
    this.list.length = 0;
    this.changed();
  }

  private sweep(now: number) {
    const keep = this.list.filter((a) => now - Math.max(a.at, a.expires) < KEEP_MS);
    if (keep.length === this.list.length) return;
    this.list.length = 0;
    this.list.push(...keep);
    this.changed();
  }

  /** Over the limit, what has already ended goes first, then the oldest still waiting. */
  private trim() {
    while (this.list.length > MAX_KEPT) {
      const ended = this.list.findIndex((a) => a.outcome);
      this.list.splice(ended >= 0 ? ended : 0, 1);
    }
  }
}

/** Is an app listening, and where does the phone say it is? */
export class CarLink {
  private streams = 0;
  private aliveAt = 0;
  private presence: { inCar: boolean; at: number } | null = null;

  opened(now: number) {
    this.streams++;
    this.aliveAt = now;
  }
  closed() {
    this.streams = Math.max(0, this.streams - 1);
  }
  alive(now: number) {
    this.aliveAt = now;
  }
  reported(inCar: boolean, now: number) {
    this.presence = { inCar, at: now };
  }
  reset() {
    this.streams = 0;
    this.aliveAt = 0;
    this.presence = null;
  }

  connected(now: number) {
    return this.streams > 0 && now - this.aliveAt <= ALIVE_MS;
  }
  /** Only a recent, plain yes from the phone counts. */
  inCar(now: number) {
    return !!this.presence?.inCar && now - this.presence.at <= PRESENCE_MS;
  }
  delivery(now: number): CarDelivery {
    return this.connected(now) ? "spoken-queued" : this.inCar(now) ? "in-car-panel-closed" : "not-in-car";
  }
}
