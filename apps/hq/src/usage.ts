import { z } from "zod";
import { ResetOutcome, USAGE_STALE_MS, UsageReading, UsageResets, UsageService, UsageWindow, scrubUsageText, usageWindowCurrent, type Outpost, type UsageAccount, type UsageResetsView } from "@hq/protocol";

/**
 * The latest subscription usage per service and account, as outposts report it (apps/outpost/src/usage), saved in
 * hq.json. Each window keeps its newest reading, whichever outpost it came from, so an account on several devices appears
 * once, and a reading from an older time can't replace a newer one. Report only: nothing here warns or steers work.
 */

/** Nothing reported for this long: forgotten. An account, or a window whose reset passed that long ago. */
const FORGET_AFTER = 30 * 24 * 60 * 60_000;
/** Outposts stamp readings with their own clocks: one running ahead can't hold back real readings for longer than this. */
const MAX_FUTURE = 5 * 60_000;
/** A count of reset credits older than this is unknown: nothing to burn from. Surveys come about every 10 minutes. */
const RESETS_FRESH = 30 * 60_000;
/** How long a finished attempt's result stays in the popup. One left unknown stays until it is settled. */
const RESULT_SHOWN = 24 * 60 * 60_000;
const MAX_ATTEMPTS = 50;

const StoredWindow = UsageWindow.extend({ readAt: z.number() });
const StoredResets = UsageResets.extend({ at: z.number() });
const StoredAttempt = z.object({
  key: z.string().uuid(),
  account: z.string().max(120),
  outpost: z.string(),
  at: z.number(),
  outcome: z.union([ResetOutcome, z.literal("pending")]),
  reason: z.string().max(160).optional(),
});
export type StoredAttempt = z.infer<typeof StoredAttempt>;
const StoredAccount = z.object({
  key: z.string().max(120),
  service: UsageService,
  account: z.string().regex(/^[a-f0-9]{64}$/),
  plan: z.string().max(48).optional(),
  planAt: z.number().optional(),
  source: z.string().max(48).optional(),
  readAt: z.number().optional(), // the newest figures; unset: never had any
  windows: z.array(StoredWindow),
  credits: z.number().optional(),
  resets: z.record(z.string(), StoredResets).optional(), // per outpost that reported them: having one is what says it can burn one
  link: z.string().max(200).optional(),
  outposts: z.record(z.string(), z.number()), // outposts it is signed in on, and when each last reported it
  notes: z.record(z.string(), z.string().max(160)), // what each outpost last said about its figures being missing
});
type StoredAccount = z.infer<typeof StoredAccount>;
const StoredProblem = z.object({ outpost: z.string(), service: UsageService, reason: z.string().max(160), at: z.number() });
type StoredProblem = z.infer<typeof StoredProblem>;

export interface UsageState {
  accounts: StoredAccount[];
  problems: StoredProblem[]; // a service an outpost couldn't check, so it can't say whose account is there
  attempts?: StoredAttempt[]; // burning a reset (usage-resets.ts), oldest first; absent in older files
}

/** What arrives from an outpost, or from G.A.R.T.H.'s own brain. Nothing in it is trusted until checked here. */
export interface UsageReportBody {
  readings: unknown[];
  scanned?: unknown[];
  problems?: unknown[];
}

let refusedLogged = false;

export class UsageStore {
  private accounts = new Map<string, StoredAccount>();
  private problems: StoredProblem[] = [];
  private attempts: StoredAttempt[] = [];

  /** Restore what was saved. A damaged entry costs that entry. */
  load(saved: unknown) {
    const s = (saved && typeof saved === "object" ? saved : {}) as { accounts?: unknown; problems?: unknown; attempts?: unknown };
    for (const t of Array.isArray(s.attempts) ? s.attempts : []) {
      const ok = StoredAttempt.safeParse(t);
      // running when HQ stopped: its answer is lost, and it may well have gone through
      if (ok.success) this.attempts.push(ok.data.outcome === "pending" ? { ...ok.data, outcome: "unknown", reason: "HQ restarted before the answer came" } : ok.data);
    }
    for (const a of Array.isArray(s.accounts) ? s.accounts : []) {
      const ok = StoredAccount.safeParse(a);
      if (ok.success) this.accounts.set(ok.data.key, ok.data);
    }
    for (const p of Array.isArray(s.problems) ? s.problems : []) {
      const ok = StoredProblem.safeParse(p);
      if (ok.success) this.problems.push(ok.data);
    }
  }

  toJSON(): UsageState {
    return { accounts: [...this.accounts.values()], problems: this.problems, ...(this.attempts.length ? { attempts: this.attempts } : {}) };
  }

  // ───────── reset credits, for usage-resets.ts ─────────

  /** Accounts of one service that have reported resets. */
  accountKeys(service: string): string[] {
    return [...this.accounts.keys()].filter((k) => k.startsWith(`${service}:`));
  }

  /** The outposts whose recent reading reported resets for this account, newest reading first. */
  resetHolders(key: string, now = Date.now()): Array<{ outpost: string; resets: z.infer<typeof StoredResets> }> {
    const a = this.accounts.get(key);
    return Object.entries(a?.resets ?? {})
      .filter(([id, r]) => now - r.at <= RESETS_FRESH && a?.outposts[id] !== undefined)
      .map(([outpost, resets]) => ({ outpost, resets }))
      .sort((x, y) => y.resets.at - x.resets.at);
  }

  hasAccount(key: string): boolean {
    return this.accounts.has(key);
  }

  attempt(key: string): StoredAttempt | undefined {
    return this.attempts.find((t) => t.key === key);
  }

  /** The account's newest attempt. */
  latestAttempt(account: string): StoredAttempt | undefined {
    return [...this.attempts].reverse().find((t) => t.account === account);
  }

  /** Begin an attempt, or begin it again under the same key. */
  startAttempt(t: Pick<StoredAttempt, "key" | "account" | "outpost">, now = Date.now()) {
    const same = this.attempts.findIndex((x) => x.key === t.key);
    if (same >= 0) this.attempts.splice(same, 1);
    this.attempts.push({ ...t, at: now, outcome: "pending" });
    while (this.attempts.length > MAX_ATTEMPTS) {
      // the newest of an account decides what it may do next, so only older ones go
      const old = this.attempts.findIndex((x) => this.latestAttempt(x.account) !== x);
      this.attempts.splice(old < 0 ? 0 : old, 1);
    }
  }

  finishAttempt(key: string, outcome: ResetOutcome, reason?: string, now = Date.now()) {
    const t = this.attempt(key);
    if (!t) return;
    t.outcome = outcome;
    t.at = now;
    if (reason) t.reason = scrubUsageText(reason);
    else delete t.reason;
  }

  /** A burn was answered and no fresh reading came: what the answer says about the count, until one does. */
  noteBurnAnswer(key: string, outcome: ResetOutcome) {
    for (const r of Object.values(this.accounts.get(key)?.resets ?? {})) {
      if (outcome === "reset") r.available = Math.max(0, r.available - 1);
      else if (outcome === "noCredit") r.available = 0;
    }
  }

  private resetsView(a: StoredAccount, where: (id: string) => { id: string; name: string; online: boolean }, now: number): { resets?: UsageResetsView } {
    const holders = this.resetHolders(a.key, now);
    const latest = this.latestAttempt(a.key);
    const unresolved = latest?.outcome === "unknown";
    const finished = [...this.attempts].reverse().find((t) => t.account === a.key && t.outcome !== "pending");
    const last = finished && finished.outcome !== "pending" && (unresolved || now - finished.at <= RESULT_SHOWN) ? { outcome: finished.outcome, at: finished.at, ...(finished.reason ? { reason: finished.reason } : {}) } : undefined;
    const burning = latest?.outcome === "pending";
    if (!holders.length && !last && !burning) return {};
    const newest = holders[0]?.resets;
    return {
      resets: {
        ...(newest ? { available: newest.available } : {}),
        ...(newest?.title ? { title: newest.title } : {}),
        ...(newest?.nextExpiresAt ? { nextExpiresAt: newest.nextExpiresAt } : {}),
        outposts: holders.map((h) => where(h.outpost)),
        ...(burning ? { burning } : {}),
        ...(unresolved ? { unresolved } : {}),
        ...(last ? { last } : {}),
      },
    };
  }

  /** Take in a report. Returns whether anything changed. Every field is checked: what doesn't fit is dropped, and logged without its contents. */
  ingest(outpostId: string, report: UsageReportBody, now = Date.now()): boolean {
    const before = JSON.stringify(this.toJSON());
    const reported = new Set<string>();
    for (const raw of report.readings) {
      const ok = UsageReading.safeParse(raw);
      if (!ok.success) {
        if (!refusedLogged) console.warn("[usage] ignored a reading that doesn't fit the protocol");
        refusedLogged = true;
        continue;
      }
      reported.add(this.apply(outpostId, ok.data, now));
    }
    for (const raw of report.scanned ?? []) {
      const service = UsageService.safeParse(raw);
      if (!service.success) continue;
      // it looked and could say: any problem is over, and an account it didn't list has signed out there
      this.problems = this.problems.filter((p) => !(p.outpost === outpostId && p.service === service.data));
      for (const a of this.accounts.values()) {
        if (a.service !== service.data || reported.has(a.key)) continue;
        delete a.outposts[outpostId];
        delete a.notes[outpostId];
        if (a.resets) delete a.resets[outpostId];
      }
    }
    for (const raw of report.problems ?? []) {
      const p = z.object({ service: UsageService, reason: z.string() }).safeParse(raw);
      if (!p.success) continue;
      this.problems = this.problems.filter((x) => !(x.outpost === outpostId && x.service === p.data.service));
      this.problems.push({ outpost: outpostId, service: p.data.service, reason: scrubUsageText(p.data.reason), at: now });
    }
    this.prune(now);
    return JSON.stringify(this.toJSON()) !== before;
  }

  private apply(outpostId: string, r: UsageReading, now: number): string {
    const key = `${r.service}:${r.account}`;
    let a = this.accounts.get(key);
    if (!a) {
      a = { key, service: r.service, account: r.account, windows: [], outposts: {}, notes: {} };
      this.accounts.set(key, a);
    }
    const readAt = Math.min(r.readAt, now + MAX_FUTURE);
    a.outposts[outpostId] = now;
    // absence clears nothing: this device's Windows side reads the same account without resets, and an old count goes stale by itself
    if (r.resets) (a.resets ??= {})[outpostId] = { ...r.resets, at: now };
    // arrival order, not reading time: this is what this outpost says now, and a session file's reading can be months old
    if (r.reason) a.notes[outpostId] = scrubUsageText(r.reason);
    else delete a.notes[outpostId];
    if (r.plan && readAt >= (a.planAt ?? 0)) {
      a.plan = r.plan;
      a.planAt = readAt;
    }
    for (const w of r.windows) {
      const at = a.windows.findIndex((x) => x.id === w.id);
      if (at < 0) a.windows.push({ ...w, readAt });
      else if (readAt >= a.windows[at].readAt) a.windows[at] = { ...w, readAt };
    }
    const hasFigures = r.windows.length > 0 || r.credits !== undefined;
    if (hasFigures && readAt >= (a.readAt ?? 0)) {
      a.readAt = readAt;
      if (r.source) a.source = r.source;
      if (r.credits !== undefined) a.credits = r.credits;
    }
    if (r.link) a.link = r.link;
    else if (hasFigures) delete a.link;
    return key;
  }

  private prune(now: number) {
    for (const [key, a] of this.accounts) {
      a.windows = a.windows.filter((w) => !(w.resetsAt && now - w.resetsAt > FORGET_AFTER));
      if (now - Math.max(0, a.readAt ?? 0, ...Object.values(a.outposts)) > FORGET_AFTER) this.accounts.delete(key);
    }
    this.problems = this.problems.filter((p) => now - p.at <= FORGET_AFTER);
    this.attempts = this.attempts.filter((t) => t.outcome === "pending" || now - t.at <= FORGET_AFTER);
  }

  /** As the UI and G.A.R.T.H. see it: one entry per account, no figure for a window that has since reset, and a problem beside the account it concerns. */
  view(outposts: Iterable<Pick<Outpost, "id" | "name" | "status">>, now = Date.now()): UsageAccount[] {
    const fleet = [...outposts];
    const name = (id: string) => fleet.find((o) => o.id === id)?.name ?? id;
    const where = (id: string) => ({ id, name: name(id), online: fleet.find((o) => o.id === id)?.status === "online" });
    // signed out everywhere: kept quietly, in case that was a passing misread of its files
    const live = [...this.accounts.values()].filter((a) => Object.keys(a.outposts).length);
    const out: UsageAccount[] = live.map((a) => ({
      key: a.key,
      service: a.service,
      ...(a.plan ? { plan: a.plan } : {}),
      ...(a.source ? { source: a.source } : {}),
      ...(a.readAt ? { readAt: a.readAt } : {}),
      stale: !a.readAt || now - a.readAt > USAGE_STALE_MS,
      windows: a.windows.map((w) => {
        if (usageWindowCurrent(w, now)) return w;
        const { usedPercent: _gone, ...rest } = w;
        return { ...rest, expired: true };
      }),
      ...(a.credits !== undefined ? { credits: a.credits } : {}),
      outposts: Object.keys(a.outposts).map(where),
      reasons: Object.entries(a.notes).map(([id, reason]) => `${name(id)}: ${reason}`),
      ...(a.link ? { link: a.link } : {}),
      ...this.resetsView(a, where, now),
    }));
    for (const p of this.problems) {
      const ofService = out.filter((a) => a.service === p.service);
      const own = ofService.find((a) => a.outposts.some((o) => o.id === p.outpost)) ?? (ofService.length === 1 ? ofService[0] : undefined);
      if (own) {
        own.reasons.push(`${name(p.outpost)}: ${p.reason}`);
        continue;
      }
      // nothing known to attach it to, but unavailable still has to show
      const key = `${p.service}:unknown`;
      const unknown = out.find((a) => a.key === key);
      if (unknown) {
        unknown.outposts.push(where(p.outpost));
        unknown.reasons.push(`${name(p.outpost)}: ${p.reason}`);
      } else out.push({ key, service: p.service, stale: true, windows: [], outposts: [where(p.outpost)], reasons: [`${name(p.outpost)}: ${p.reason}`] });
    }
    return out.sort((a, b) => UsageService.options.indexOf(a.service) - UsageService.options.indexOf(b.service));
  }
}
