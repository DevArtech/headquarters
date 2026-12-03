import { USAGE_SERVICE_NAME, usageWindowCurrent, type ResetOutcome, type UsageAccount } from "@hq/protocol";

/** What the usage popup says about reset credits, apart from React, so the rules can be tested alone. */

/** Below this in every window, a burn would mostly go to waste. */
export const LOW_USAGE_PERCENT = 50;

export interface ResetPanel {
  /** "3 resets available". Unset at zero or unknown. */
  quantity?: string;
  /** May offer the burn: there is one, an outpost that holds it is online, and nothing is running or unsettled. */
  canBurn: boolean;
  /** The latest attempt is unknown, and an outpost is there to try it again under the same key. */
  canRetry: boolean;
  burning: boolean;
  /** Why a count is shown with no button. */
  blocked?: string;
}

export function resetPanel(a: Pick<UsageAccount, "resets">): ResetPanel | null {
  const r = a.resets;
  if (!r) return null;
  const n = r.available ?? 0;
  const online = r.outposts.some((o) => o.online);
  const burning = !!r.burning;
  const unresolved = !!r.unresolved;
  return {
    ...(n > 0 ? { quantity: `${n} ${n === 1 ? "reset" : "resets"} available` } : {}),
    canBurn: n > 0 && online && !burning && !unresolved,
    canRetry: unresolved && online && !burning,
    burning,
    ...(n > 0 && !online ? { blocked: "The outpost holding this account is offline, so it can't burn one now." } : {}),
  };
}

/** The account, in words: a hash prefix, as the identity itself never reaches HQ. */
export function accountName(a: Pick<UsageAccount, "key" | "service" | "plan">): string {
  const hash = a.key.split(":")[1]?.slice(0, 8);
  return `${USAGE_SERVICE_NAME[a.service]}${a.plan ? ` ${a.plan}` : ""} account${hash ? ` ${hash}` : ""}`;
}

/** Each window now, plainly. A window past its reset or never read has no figure to give. */
export function windowFigures(a: Pick<UsageAccount, "windows">, now: number): string[] {
  return a.windows.map((w) => `${w.label} ${w.usedPercent !== undefined && usageWindowCurrent(w, now) ? `${Math.round(w.usedPercent)}% used` : "unavailable"}`);
}

/** A warning for the confirmation. It never blocks: the operator decides. */
export function burnWarning(a: Pick<UsageAccount, "windows">, now: number): string | undefined {
  const figures = a.windows.filter((w) => usageWindowCurrent(w, now)).map((w) => w.usedPercent).filter((u): u is number => u !== undefined);
  if (!figures.length) return "Current usage is unknown, so this could waste a credit.";
  return Math.max(...figures) < LOW_USAGE_PERCENT ? "Current usage is low, so this would waste most of a credit." : undefined;
}

export function outcomeText(outcome: ResetOutcome): string {
  switch (outcome) {
    case "reset":
      return "Reset done. One credit was used.";
    case "nothingToReset":
      return "Nothing to reset, so the credit was kept.";
    case "noCredit":
      return "No credits left, so nothing was reset.";
    case "alreadyRedeemed":
      return "Already redeemed: this attempt had already gone through, and no second credit was used.";
    case "failed":
      return "Failed: the burn didn't happen, and no credit was used.";
    case "unknown":
      return "Result unknown: it may have gone through. Check the count before doing anything else.";
  }
}

/** A key for one confirmed attempt. crypto.randomUUID exists only on https or localhost, and HQ is also reached over plain http on the tailnet. */
export function newAttemptKey(): string {
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
