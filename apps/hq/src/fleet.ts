import type { WebSocket } from "ws";
import { OutpostToHq, type Op, type OpArgs, type Request } from "@hq/protocol";
import { newId } from "@hq/protocol";
import { LOCAL_OUTPOST, PHONE_DEVICE_ID, type World } from "./world.js";

/** How far an outpost's load (0–1) must move before a heartbeat sends the UI a full snapshot. */
const LOAD_STEP = 0.1;
/** Outposts beat every 10 s: one silent for this long is treated as gone (a half-open link never closes by itself). */
const SILENCE_LIMIT = 30_000;

/** At most one log line per refused address in this window. */
const REJECT_LOG_EVERY = 60_000;
/** At most one notification (and one G.A.R.T.H. event) per refused outpost in this window. */
const REJECT_NOTIFY_EVERY = 60 * 60_000;
/** Refused clients HQ doesn't know, most recent first. */
const MAX_REJECTED = 10;

/** A client refused at /ws/outpost that isn't an outpost HQ knows (connected or remembered in hq.json). */
export interface RejectedClient {
  address: string;
  name?: string; // what it claims (X-Outpost-Name); unverified
  id?: string; // X-Outpost-Id; unverified
  firstAt: number;
  lastAt: number;
  count: number;
}

/** What an outpost upgrade claims about itself, from headers newer outposts send (never the token). */
export interface OutpostClaim {
  address: string;
  name?: string;
  id?: string;
}

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

/** Registry of connected Outposts + request/response plumbing over their sockets. */
export class Fleet {
  private sockets = new Map<string, WebSocket>();
  private pending = new Map<string, Pending>();
  /** Each outpost's load as of the last snapshot a heartbeat caused. */
  private shownLoad = new Map<string, number>();
  /** When each socket last sent anything. */
  private heard = new Map<WebSocket, number>();
  /** Refused clients HQ doesn't know (fleet_status shows them). */
  rejected: RejectedClient[] = [];
  /** When a refusal was last logged, per address; and last notified, per outpost. */
  private rejectLogged = new Map<string, number>();
  private rejectNotified = new Map<string, number>();
  /** Outposts already logged as connecting with HQ_TOKEN_PREVIOUS (logged once each). */
  private previousLogged = new Set<string>();
  /** The outpost process behind each socket (X-Outpost-Instance; absent from older outposts). */
  private instances = new Map<WebSocket, string>();
  /** When a duplicate was last logged, per outpost id. */
  private duplicateLogged = new Map<string, number>();

  constructor(private world: World) {
    setInterval(() => this.sweep(), 5_000).unref();
  }

  /**
   * An outpost upgrade was refused for a bad token. Logs it (once a minute per address), flags the outpost if HQ
   * knows it (else keeps it in `rejected`), and raises a warning once an hour per outpost. Returns the text for
   * G.A.R.T.H.'s [event] when it should be told (same hourly limit), else null.
   */
  authRejected(claim: OutpostClaim): string | null {
    const now = Date.now();
    // an outpost that's online right now isn't the one being refused (a stray second process, or someone borrowing its name)
    // known: connected since HQ started, or remembered from hq.json; by name, the most recently seen one
    const match =
      (claim.id ? this.world.outposts.get(claim.id) : undefined) ??
      (claim.name ? [...this.world.outposts.values()].filter((o) => o.name === claim.name && !o.embedded).sort((a, b) => b.lastSeen - a.lastSeen)[0] : undefined);
    const known = match && match.status !== "online" ? match : undefined;
    const who = known?.name ?? claim.name ?? "an unnamed client (an outpost too old to say its name, or not an outpost)";

    if (now - (this.rejectLogged.get(claim.address) ?? 0) >= REJECT_LOG_EVERY) {
      this.rejectLogged.set(claim.address, now);
      console.warn(`[fleet] refused outpost connection from ${claim.address} (claims ${claim.name ? `"${claim.name}"` : "no name"}${claim.id ? `, id ${claim.id}` : ""}): its HQ_TOKEN doesn't match`);
    }

    if (known) {
      const changed = !known.authRejected;
      known.authRejected = true;
      known.authRejectedAt = now;
      // the UI only needs a new snapshot when the badge appears; the time is for fleet_status
      if (changed) this.world.changed();
    } else {
      const r = this.rejected.find((x) => x.address === claim.address && x.name === claim.name && x.id === claim.id);
      if (r) (r.lastAt = now), r.count++;
      else this.rejected.unshift({ address: claim.address, name: claim.name, id: claim.id, firstAt: now, lastAt: now, count: 1 });
      this.rejected.sort((a, b) => b.lastAt - a.lastAt);
      this.rejected.length = Math.min(this.rejected.length, MAX_REJECTED);
    }

    const key = known?.id ?? claim.id ?? (claim.name ? `name:${claim.name}` : `addr:${claim.address}`);
    if (now - (this.rejectNotified.get(key) ?? 0) < REJECT_NOTIFY_EVERY) return null;
    this.rejectNotified.set(key, now);
    const label = known || claim.name ? `Outpost ${who}` : `A client at ${claim.address}`;
    this.world.notify({
      level: "warn",
      title: `${label} is being refused: its HQ_TOKEN doesn't match`,
      body: `Connecting from ${claim.address}. Set HQ_TOKEN on that device to the value in HQ's .env and it reconnects by itself within 5 minutes (or set HQ_TOKEN_PREVIOUS on HQ to the old token while you move devices over).`,
    });
    return (
      `${label} (${claim.address}${claim.id ? `, id ${claim.id}` : ""}${known ? "" : ", not an outpost HQ knows"}) is trying to connect but HQ refuses it: its HQ_TOKEN doesn't match HQ's. ` +
      `It shows as offline until fixed. Tell the operator briefly: set HQ_TOKEN on that device to HQ's value (it retries on its own every few minutes, no restart needed), or set HQ_TOKEN_PREVIOUS on HQ to the old token during a rotation. fleet_status lists refused outposts (authRejected) and unknown refused clients (rejectedClients). You'll hear about it at most once an hour.`
    );
  }

  /**
   * Whether an upgrade claiming an outpost id should be refused (409) because a different, live process already
   * holds that id (e.g. a standalone hq-local next to HQ's embedded one, or a second `pnpm dev`). The connection
   * that is there keeps it (even from an outpost too old to send its instance); the newcomer retries every 30 s and
   * takes over once the other goes quiet. A reconnect of the same process, or a newcomer too old to send its
   * instance, replaces the old socket as before.
   */
  duplicate(claim: OutpostClaim & { instance?: string }): boolean {
    if (!claim.id || !claim.instance) return false;
    const ws = this.sockets.get(claim.id);
    if (!ws || ws.readyState !== ws.OPEN || this.instances.get(ws) === claim.instance) return false;
    // heartbeats come every 10 s: a socket silent longer may be a dead process's half-open link
    if (Date.now() - (this.heard.get(ws) ?? 0) > 15_000) return false;
    const now = Date.now();
    if (now - (this.duplicateLogged.get(claim.id) ?? 0) >= REJECT_LOG_EVERY) {
      this.duplicateLogged.set(claim.id, now);
      console.warn(
        `[fleet] refused a second outpost process as ${claim.id} from ${claim.address}${claim.name ? ` ("${claim.name}")` : ""}: another live one is connected under that id` +
          (claim.id === LOCAL_OUTPOST ? ". Run either HQ's embedded outpost or the standalone OUTPOST_LOCAL=1 one, not both (pnpm dev / pnpm start set HQ_EMBED_OUTPOST=0)." : "."),
      );
    }
    return true;
  }

  /** Drop outposts that have gone quiet: mark them offline and cut the socket, so they dial in again. */
  private sweep() {
    const now = Date.now();
    for (const [id, ws] of this.sockets) {
      if (now - (this.heard.get(ws) ?? now) <= SILENCE_LIMIT) continue;
      console.log(`[fleet] outpost silent for ${SILENCE_LIMIT / 1000}s, dropping it: ${id}`);
      this.sockets.delete(id);
      this.heard.delete(ws);
      const o = this.world.outposts.get(id);
      if (o) (o.status = "offline"), this.world.changed();
      ws.terminate();
    }
  }

  /** A socket that passed the token check; previousToken: it used HQ_TOKEN_PREVIOUS. */
  attach(ws: WebSocket, opts: { previousToken?: boolean; instance?: string } = {}) {
    let outpostId: string | null = null;
    this.heard.set(ws, Date.now());
    if (opts.instance) this.instances.set(ws, opts.instance);

    ws.on("message", (raw) => {
      this.heard.set(ws, Date.now());
      let msg;
      try {
        msg = OutpostToHq.parse(JSON.parse(raw.toString()));
      } catch (e) {
        console.warn("[fleet] bad frame:", (e as Error).message);
        return;
      }
      switch (msg.type) {
        case "hello": {
          if (msg.outpost.id === PHONE_DEVICE_ID) return void ws.close(); // that id is the phone's, which never comes through here
          outpostId = msg.outpost.id;
          this.sockets.get(outpostId)?.close();
          this.sockets.set(outpostId, ws);
          // HQ's own flags, never taken from the hello: it got in, so any earlier refusal is over
          const { authRejected: _r, authRejectedAt: _ra, usingPreviousToken: _p, ...info } = msg.outpost;
          // hq-local is the HQ machine's own outpost whether it runs inside HQ or as its own process (OUTPOST_LOCAL=1)
          const local = info.embedded || outpostId === LOCAL_OUTPOST;
          this.world.outposts.set(outpostId, { ...info, embedded: local, status: "online", lastSeen: Date.now(), ...(opts.previousToken ? { usingPreviousToken: true } : {}) });
          this.rejected = this.rejected.filter((r) => !(r.id ? r.id === outpostId : r.name === info.name));
          this.shownLoad.set(outpostId, msg.outpost.load ?? 0);
          console.log(`[fleet] outpost online: ${msg.outpost.name} (${outpostId})`);
          if (opts.previousToken && !this.previousLogged.has(outpostId)) {
            this.previousLogged.add(outpostId);
            console.warn(`[fleet] outpost ${msg.outpost.name} (${outpostId}) connected with HQ_TOKEN_PREVIOUS: set its HQ_TOKEN to the current token`);
          }
          this.world.changed();
          this.world.emit("outpost.hello", outpostId);
          break;
        }
        case "heartbeat": {
          if (!outpostId) return;
          const o = this.world.outposts.get(outpostId);
          if (!o) return;
          o.lastSeen = Date.now();
          o.load = msg.load;
          // a heartbeat changes nothing on screen but the load (status, harnesses and agents arrive in their own
          // messages, each with a snapshot): a full snapshot only when the load has moved noticeably since the
          // last one sent for it; otherwise a tiny beat that keeps the orb's heartbeat flash and load live
          if (Math.abs((msg.load ?? 0) - (this.shownLoad.get(outpostId) ?? 0)) > LOAD_STEP) {
            this.shownLoad.set(outpostId, msg.load ?? 0);
            this.world.changed();
          } else {
            this.world.toUi({ type: "outpost.beat", outpostId, lastSeen: o.lastSeen, ...(msg.load !== undefined ? { load: msg.load } : {}) });
          }
          break;
        }
        case "res": {
          const p = this.pending.get(msg.id);
          if (!p) return;
          this.pending.delete(msg.id);
          clearTimeout(p.timer);
          msg.ok ? p.resolve(msg.data) : p.reject(new Error(msg.error ?? "unknown error"));
          break;
        }
        case "agents": {
          if (!outpostId) return;
          for (const [id, a] of this.world.agents) if (a.outpostId === outpostId) this.world.agents.delete(id);
          for (const a of msg.agents) this.world.agents.set(a.id, a);
          this.world.changed();
          this.world.emit("outpost.agents", outpostId, msg.agents);
          break;
        }
        case "event": {
          this.world.emit("agent.event", msg);
          break;
        }
        case "usage": {
          if (!outpostId) return;
          if (this.world.usage.ingest(outpostId, msg)) this.world.changed();
          else this.world.persist(); // a newer reading of the same figures: its age changes, and nothing on screen needs telling now
          break;
        }
      }
    });

    ws.on("close", () => {
      this.heard.delete(ws);
      this.instances.delete(ws);
      if (!outpostId) return;
      if (this.sockets.get(outpostId) === ws) {
        this.sockets.delete(outpostId);
        const o = this.world.outposts.get(outpostId);
        if (o) (o.status = "offline"), this.world.changed();
        console.log(`[fleet] outpost offline: ${outpostId}`);
      }
    });
  }

  request<K extends Op>(outpostId: string, op: K, args: OpArgs<K>, timeoutMs = 30_000): Promise<unknown> {
    const ws = this.sockets.get(outpostId);
    if (!ws || ws.readyState !== ws.OPEN) return Promise.reject(new Error(`outpost ${outpostId} is offline`));
    const req: Request = { type: "req", id: newId("r_"), op, args };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(req.id);
        reject(new Error(`request ${op} to ${outpostId} timed out`));
      }, timeoutMs);
      this.pending.set(req.id, { resolve, reject, timer });
      ws.send(JSON.stringify(req));
    });
  }

  online(): string[] {
    return [...this.sockets.keys()];
  }
}
