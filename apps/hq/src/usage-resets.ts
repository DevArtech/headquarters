import { z } from "zod";
import { ResetOutcome, UsageService, type Op, type OpArgs } from "@hq/protocol";
import crypto from "node:crypto";
import { readSecret, writeSecret } from "./secrets.js";
import type { UsageStore } from "./usage.js";

/**
 * Burning a rate-limit reset, which can't be undone and spends the operator's real credit. POST /api/usage/resets/burn comes
 * here, and that route takes only a browser's login cookie. The one other way in is an allowance the operator grants from that
 * same page, for a set number of Codex resets for a limited time, always leaving at least one: burnAllowed(), which only
 * G.A.R.T.H.'s codex_reset_use tool calls, and only in a turn the operator or their schedule started. No task or event has a way in.
 *
 * Never two for one confirmation. Nothing awaits between the checks in burn() and the attempt being marked as running, so
 * concurrent requests can't both pass. A request for a key that has been answered gets that answer without asking
 * again, and while an account's latest attempt is unknown, only that attempt runs, under its key, whatever key a
 * request brings: the backend then either finishes it or says it had already completed.
 */

/** Longer than the outpost's own limits (10 s + 10 s + 30 s), so a late answer still arrives while HQ is listening. */
const BURN_LIMIT_MS = 55_000;
const READ_LIMIT_MS = 70_000;

export const BurnRequest = z.object({
  account: z.string().regex(/^[a-z]+:[a-f0-9]{64}$/),
  outpost: z.string().regex(/^[\w.:-]{1,120}$/).optional(),
  idempotencyKey: z.string().uuid(),
});

export interface BurnReply {
  status: 200 | 400 | 404 | 409;
  body: { outcome: ResetOutcome; reason?: string; repeated?: true } | { error: string };
}

interface FleetLike {
  request<K extends Op>(outpostId: string, op: K, args: OpArgs<K>, timeoutMs?: number): Promise<unknown>;
  online(): string[];
}
interface WorldLike {
  usage: UsageStore;
  changed(): void;
  flush(): void;
}

const Answer = z.object({ outcome: ResetOutcome, reason: z.string().max(160).optional() });
const CACHEABLE = new Set<string>(["reset", "nothingToReset", "noCredit", "alreadyRedeemed"]);

export interface ResetAllowance { service: "codex"; remaining: number; until: number }
const ALLOWANCE = "reset-allowance.json";

export class ResetBurner {
  allowance(now = Date.now()): ResetAllowance | undefined {
    const a = readSecret<ResetAllowance>(ALLOWANCE);
    return a && a.remaining > 0 && now < a.until ? a : undefined;
  }

  /** From the operator's own tap: up to `count` resets, for `hours`, never the last one. */
  grantAllowance(count: number, hours: number, now = Date.now()): ResetAllowance {
    const allowance: ResetAllowance = { service: "codex", remaining: Math.max(0, Math.min(3, Math.floor(count))), until: now + Math.min(72, hours) * 3_600_000 };
    writeSecret(ALLOWANCE, allowance);
    console.log(`[usage] reset allowance: ${allowance.remaining} until ${new Date(allowance.until).toISOString()}`);
    return allowance;
  }

  /** One reset from the allowance, if the account would still hold another afterwards. */
  async burnAllowed(): Promise<{ used: boolean; reason: string; remaining: number; left?: number }> {
    const a = this.allowance();
    if (!a) return { used: false, reason: "there's no allowance, or it has run out or expired", remaining: 0 };
    const account = this.world.usage.accountKeys(a.service).find((k) => this.world.usage.resetHolders(k).length);
    if (!account) return { used: false, reason: "no outpost has reported Codex resets lately", remaining: a.remaining };
    const available = this.world.usage.resetHolders(account)[0].resets.available;
    if (available < 2) return { used: false, reason: "only the last reset is left, and that one is kept", remaining: a.remaining };
    const r = await this.burn({ account, idempotencyKey: crypto.randomUUID() });
    const outcome = "outcome" in r.body ? r.body.outcome : undefined;
    if (outcome !== "reset") return { used: false, reason: "outcome" in r.body ? `${r.body.outcome}${r.body.reason ? `: ${r.body.reason}` : ""}` : r.body.error, remaining: a.remaining };
    const remaining = a.remaining - 1;
    writeSecret(ALLOWANCE, { ...a, remaining });
    return { used: true, reason: "reset", remaining, left: available - 1 };
  }

  /** The attempt running now, per account: serialises them, and lets a repeat of its key wait for the same answer. */
  private running = new Map<string, { key: string; done: Promise<BurnReply> }>();

  constructor(private world: WorldLike, private fleet: FleetLike) {}

  private audit(account: string, key: string, outpost: string, what: string) {
    console.log(`[usage] reset burn: ${what} account=${account.split(":")[1]} service=${account.split(":")[0]} outpost=${outpost} attempt=${key.slice(0, 8)}`);
  }

  private refuse(status: 404 | 409, error: string, account: string, key: string, outpost = "-"): BurnReply {
    this.audit(account, key, outpost, `refused (${error})`);
    return { status, body: { error } };
  }

  burn(input: unknown): Promise<BurnReply> {
    const parsed = BurnRequest.safeParse(input);
    if (!parsed.success) return Promise.resolve({ status: 400, body: { error: "bad request" } });
    const { account, outpost: asked, idempotencyKey } = parsed.data;
    const usage = this.world.usage;
    const service = UsageService.safeParse(account.split(":")[0]);
    if (!service.success || !usage.hasAccount(account)) return Promise.resolve(this.refuse(404, "no such account", account, idempotencyKey));

    const earlier = usage.attempt(idempotencyKey);
    if (earlier && earlier.account !== account) return Promise.resolve(this.refuse(409, "that key belongs to another account", account, idempotencyKey));
    if (earlier && CACHEABLE.has(earlier.outcome)) {
      this.audit(account, idempotencyKey, earlier.outpost, `repeat of a finished attempt, not sent (${earlier.outcome})`);
      return Promise.resolve({ status: 200, body: { outcome: earlier.outcome as ResetOutcome, ...(earlier.reason ? { reason: earlier.reason } : {}), repeated: true } });
    }

    const busy = this.running.get(account);
    if (busy) return busy.key === idempotencyKey ? busy.done : Promise.resolve(this.refuse(409, "a burn is already running on this account", account, idempotencyKey));

    const latest = usage.latestAttempt(account);
    const retrying = latest?.outcome === "unknown";
    const key = retrying ? latest.key : idempotencyKey;

    const holders = usage.resetHolders(account);
    if (!holders.length) return Promise.resolve(this.refuse(409, "no outpost has reported resets for this account lately", account, key));
    if (asked && !holders.some((h) => h.outpost === asked)) return Promise.resolve(this.refuse(409, "that outpost doesn't hold this account", account, key, asked));
    const online = new Set(this.fleet.online());
    // Claude's request names a grant, and only the device that ran the attempt remembers which: Codex's backend chooses for itself
    const pinned = retrying && service.data === "claude" ? latest.outpost : undefined;
    const outpost = pinned ? (online.has(pinned) ? pinned : undefined) : (asked && online.has(asked) ? asked : undefined) ?? (asked ? undefined : holders.find((h) => online.has(h.outpost))?.outpost);
    if (!outpost) return Promise.resolve(this.refuse(409, pinned ? "the outpost that ran this attempt is offline" : "the outpost holding this account is offline", account, key, pinned ?? asked));
    if (!retrying && holders[0].resets.available < 1) return Promise.resolve(this.refuse(409, "this account has no resets available", account, key, outpost));

    // on disk before anything is sent: a restart from here on remembers this as unknown, and retries it under this key
    usage.startAttempt({ key, account, outpost });
    this.world.changed();
    this.world.flush();
    this.audit(account, key, outpost, retrying ? "retrying with the same key" : "sending");
    const done = this.run(account, service.data, key, outpost, retrying);
    this.running.set(account, { key, done });
    return done;
  }

  private async run(account: string, service: UsageService, key: string, outpost: string, retrying: boolean): Promise<BurnReply> {
    // the first await: burn() has registered this by the time anything else can run
    const hash = account.split(":")[1];
    let outcome: ResetOutcome = "unknown";
    let reason: string | undefined;
    try {
      const answer = Answer.safeParse(await this.fleet.request(outpost, "usage.resets.consume", { service, account: hash, idempotencyKey: key }, BURN_LIMIT_MS));
      if (answer.success) ({ outcome, reason } = answer.data);
      else reason = "the outpost's answer made no sense";
    } catch {
      reason = "no answer from the outpost";
    }
    // this try didn't happen, but the earlier one may have: settling here would let a new key spend a second credit
    if (retrying && outcome === "failed") {
      outcome = "unknown";
      reason = `${reason ?? "This try failed."} The earlier attempt is still unsettled.`;
    }
    this.running.delete(account);
    const usage = this.world.usage;
    usage.finishAttempt(key, outcome, reason);
    usage.noteBurnAnswer(account, outcome);
    this.world.changed();
    this.world.flush();
    this.audit(account, key, outpost, `outcome=${outcome}`);
    void this.refresh(service, hash, outpost);
    return { status: 200, body: { outcome, ...(reason ? { reason } : {}) } };
  }

  /** The count and figures as they are now. A failure only means they wait for the next survey. */
  private async refresh(service: UsageService, account: string, outpost: string) {
    try {
      const r = (await this.fleet.request(outpost, "usage.resets.read", { service, account }, READ_LIMIT_MS)) as { reading?: unknown } | null;
      if (r?.reading && this.world.usage.ingest(outpost, { readings: [r.reading] })) this.world.changed();
    } catch {
      console.warn("[usage] couldn't read the count again after a burn; the next survey will");
    }
  }
}
