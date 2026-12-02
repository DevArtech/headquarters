import { BRAIN_NAME, CarAutoplayMode, GarthBrainKind, PushLevel, type Settings } from "@hq/protocol";
import { validHhmm } from "./push.js";
import { CALL_LIMITS } from "./twilio.js";
import { syncBcl, syncBclElide, syncBclFold } from "./bcl.js";
import { setVoice, voiceConfig } from "./voice.js";
import type { World } from "./world.js";

const STARTUP = ["last", "general", "new"];

/** A change to the settings. null clears an optional field back to its default. */
export type SettingsPatch = {
  brain?: GarthBrainKind | null;
  model?: string | null;
  startupChannel?: string;
  voice?: string | null;
  voiceSpeed?: number | null;
  voiceOn?: boolean;
  pushEnabled?: boolean | null;
  pushLevels?: PushLevel[] | null;
  quietHours?: { start: string; end: string } | null;
  bcl?: boolean | null;
  bclElide?: boolean | null;
  bclFold?: boolean | null;
  bclShare?: boolean | null;
  carAutoplay?: CarAutoplayMode | null;
};

/**
 * Validate and apply a settings change from the panel or from G.A.R.T.H. Settings are defaults:
 * the brain applies to channels created afterwards (existing channels keep the brain they run on),
 * the startup channel and voiceOn apply when the UI is loaded, and the voice applies from the next
 * sentence spoken.
 */
export async function updateSettings(world: World, patch: SettingsPatch): Promise<Settings> {
  const next: Settings = { ...world.settings };

  if (patch.brain !== undefined) {
    if (patch.brain === null) delete next.brain;
    else {
      if (!GarthBrainKind.safeParse(patch.brain).success) throw new Error(`unknown brain "${patch.brain}" (one of: ${GarthBrainKind.options.join(", ")})`);
      if (!world.brains.includes(patch.brain)) throw new Error(`${BRAIN_NAME[patch.brain]} isn't installed here (available: ${world.brains.join(", ")})`);
      next.brain = patch.brain;
    }
    // a different brain makes the old model meaningless unless one is given alongside it
    if (patch.model === undefined && next.brain !== world.settings.brain) delete next.model;
  }
  if (patch.model !== undefined) {
    if (patch.model === null || !patch.model.trim()) delete next.model;
    else next.model = patch.model.trim();
  }
  if (patch.startupChannel !== undefined) {
    const v = patch.startupChannel.trim();
    if (!STARTUP.includes(v) && !world.channels.has(v)) throw new Error(`startupChannel must be "last", "general", "new" or a channel id`);
    next.startupChannel = v;
  }
  // Jellyfin's Car Songs when the phone connects to Android Auto (car-autoplay.ts); applies at the next connection
  if (patch.carAutoplay !== undefined) {
    if (patch.carAutoplay === null) delete next.carAutoplay;
    else {
      if (!CarAutoplayMode.safeParse(patch.carAutoplay).success) throw new Error(`carAutoplay must be one of: ${CarAutoplayMode.options.join(", ")} (or null for the default, resume)`);
      next.carAutoplay = patch.carAutoplay;
    }
  }
  if (patch.voiceOn !== undefined) next.voiceOn = !!patch.voiceOn;
  // phone notifications (push.ts)
  if (patch.pushEnabled !== undefined) patch.pushEnabled === null ? delete next.pushEnabled : (next.pushEnabled = !!patch.pushEnabled);
  if (patch.pushLevels !== undefined) {
    if (patch.pushLevels === null) delete next.pushLevels;
    else {
      if (!Array.isArray(patch.pushLevels) || patch.pushLevels.some((l) => !PushLevel.safeParse(l).success))
        throw new Error(`pushLevels must be a list of: ${PushLevel.options.join(", ")}`);
      next.pushLevels = [...new Set(patch.pushLevels)];
    }
  }
  if (patch.quietHours !== undefined) {
    if (patch.quietHours === null) delete next.quietHours;
    else {
      const { start, end } = patch.quietHours ?? ({} as { start?: string; end?: string });
      if (typeof start !== "string" || typeof end !== "string" || !validHhmm(start) || !validHhmm(end))
        throw new Error('quietHours must be { start: "HH:MM", end: "HH:MM" } in local 24-hour time (or null for none)');
      next.quietHours = { start: start.trim().padStart(5, "0"), end: end.trim().padStart(5, "0") };
    }
  }
  // billion-context-lite: brain processes started from now on go through it (or, off, direct again)
  if (patch.bcl !== undefined) {
    if (patch.bcl !== null && typeof patch.bcl !== "boolean") throw new Error("bcl must be true or false (or null for the default, off)");
    patch.bcl ? (next.bcl = true) : delete next.bcl;
  }
  // bcl phase 2: stale tool output elided from Claude Code processes started from now on (or, off, no longer asked for)
  if (patch.bclElide !== undefined) {
    if (patch.bclElide !== null && typeof patch.bclElide !== "boolean") throw new Error("bclElide must be true or false (or null for the default, off)");
    patch.bclElide ? (next.bclElide = true) : delete next.bclElide;
  }
  // bcl phase 3: old exchanges folded into summaries and old images elided, for the requests elision is on for
  if (patch.bclFold !== undefined) {
    if (patch.bclFold !== null && typeof patch.bclFold !== "boolean") throw new Error("bclFold must be true or false (or null for the default, off)");
    patch.bclFold ? (next.bclFold = true) : delete next.bclFold;
  }
  // all brains share a channel's context (docs/brains.md): on unless set false, from the next brain switch and each brain process's next start
  if (patch.bclShare !== undefined) {
    if (patch.bclShare !== null && typeof patch.bclShare !== "boolean") throw new Error("bclShare must be true or false (or null for the default, on)");
    patch.bclShare === false ? (next.bclShare = false) : delete next.bclShare;
  }
  if (patch.voice !== undefined || patch.voiceSpeed !== undefined) {
    const now = await setVoice({
      voice: patch.voice === null ? process.env.GARTH_VOICE ?? "am_michael" : patch.voice ?? undefined,
      speed: patch.voiceSpeed === null ? Number(process.env.GARTH_VOICE_SPEED ?? 1.05) : patch.voiceSpeed ?? undefined,
    });
    if (patch.voice !== undefined) patch.voice === null ? delete next.voice : (next.voice = now.voice);
    if (patch.voiceSpeed !== undefined) patch.voiceSpeed === null ? delete next.voiceSpeed : (next.voiceSpeed = now.speed);
  }

  // existing channels keep the brain they run on; only channels created from now on use the new default
  if (next.brain !== world.settings.brain || next.model !== world.settings.model) {
    for (const c of world.channels.values()) c.brain ??= world.brainOf(c);
  }
  world.settings = next;
  world.changed();
  if (patch.bclElide !== undefined) syncBclElide(!!next.bclElide);
  if (patch.bclFold !== undefined) syncBclFold(!!next.bclFold);
  if (patch.bcl !== undefined) syncBcl(!!next.bcl);
  return next;
}

/** The settings that decide when G.A.R.T.H. may ring the operator. null clears one back to its default. */
export type CallSettingsPatch = { callOnFailure?: boolean | null; callMinIntervalMinutes?: number | null; callsPerDay?: number | null };

/**
 * Separate from updateSettings on purpose. POST /api/settings hands its body to that, and HQ_TOKEN, which every outpost
 * holds, opens that route, so these keys mean nothing there. Only update_settings in an operator's own turn gets here.
 */
export function updateCallSettings(world: World, patch: CallSettingsPatch): Settings {
  const next: Settings = { ...world.settings };
  if (patch.callOnFailure !== undefined) {
    if (patch.callOnFailure !== null && typeof patch.callOnFailure !== "boolean") throw new Error("callOnFailure must be true or false (or null for the default, false)");
    patch.callOnFailure === null ? delete next.callOnFailure : (next.callOnFailure = patch.callOnFailure);
  }
  const whole = (v: number, l: { min: number; max: number }, what: string) => {
    if (!Number.isInteger(v) || v < l.min || v > l.max) throw new Error(`${what} must be a whole number from ${l.min} to ${l.max}`);
    return v;
  };
  if (patch.callMinIntervalMinutes !== undefined) patch.callMinIntervalMinutes === null ? delete next.callMinIntervalMinutes : (next.callMinIntervalMinutes = whole(patch.callMinIntervalMinutes, CALL_LIMITS.minIntervalMinutes, "callMinIntervalMinutes"));
  if (patch.callsPerDay !== undefined) patch.callsPerDay === null ? delete next.callsPerDay : (next.callsPerDay = whole(patch.callsPerDay, CALL_LIMITS.perDay, "callsPerDay"));
  world.settings = next;
  world.changed();
  return next;
}

/** Apply saved voice settings at boot (before the voice model is loaded). */
export function applyVoiceSettings(s: Settings) {
  if (s.voice) voiceConfig.voice = s.voice;
  if (s.voiceSpeed) voiceConfig.speed = s.voiceSpeed;
}
