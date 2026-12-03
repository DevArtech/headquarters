import path from "node:path";
import { pathToFileURL } from "node:url";
import { loadHqEnv } from "./env.js";
import { JELLYFIN_HOSTS, openLoginFor } from "./credentials.js";
import { JELLYFIN_URL, Jellyfin, ReportClock, parseJfDate, pickSession, ticksToMs } from "./jellyfin.js";

/**
 * Measures how fresh Jellyfin's progress is (docs/jellyfin.md): reads the operator's sessions every second, read-only, and prints a
 * line each time the playing app's report changes: the gap since the previous report, the position it carries, and how far that is from
 * where the previous report plus wall-clock time said it would be (the drift a karaoke anchor sees). Prints no key. Stop with Ctrl-C.
 *   pnpm --filter @hq/hq exec node --import tsx src/jellyfin-watch.ts [seconds=120] [--ws]
 * --ws also opens Jellyfin's session websocket and counts the Sessions pushes it sends (no commands are sent either way).
 */
async function main() {
  loadHqEnv();
  const secs = Number(process.argv.find((a) => /^\d+$/.test(a))) || 120;
  const j = new Jellyfin();
  const clock = new ReportClock();
  let prev: { rep: number; pos: number; at: number } | undefined;
  const end = Date.now() + secs * 1000;
  console.log(`watching Jellyfin sessions for ${secs} s (read-only)`);
  const pushes: number[] = [];
  if (process.argv.includes("--ws")) {
    const login = openLoginFor("jellyfin");
    if (!login) throw new Error("no Jellyfin key saved");
    const base = new URL(process.env.HQ_JELLYFIN_URL?.trim() || JELLYFIN_URL);
    if (!JELLYFIN_HOSTS.includes(base.hostname)) throw new Error("not a Jellyfin host");
    const ws = new WebSocket(`${base.protocol === "https:" ? "wss" : "ws"}://${base.host}/socket?api_key=${login.password}&deviceId=headquarters-watch`);
    ws.onopen = () => {
      console.log("websocket open; subscribing to session updates (SessionsStart, every 1.5 s)");
      ws.send(JSON.stringify({ MessageType: "SessionsStart", Data: "0,1500" }));
    };
    ws.onmessage = (m) => {
      try {
        const msg = JSON.parse(String(m.data)) as { MessageType?: string };
        if (msg.MessageType === "Sessions") pushes.push(Date.now());
      } catch {
        /* not JSON */
      }
    };
    ws.onerror = () => console.log("websocket error");
    setTimeout(() => ws.close(), secs * 1000).unref();
  }
  while (Date.now() < end) {
    const sent = Date.now();
    try {
      const s = pickSession(await j.sessions());
      const now = Date.now();
      const mid = Math.round(sent + (now - sent) / 2);
      if (!s?.NowPlayingItem) console.log(`${new Date(now).toISOString()} no music playing (${s ? "session open, idle" : "no controllable session"})`);
      else {
        const rep = parseJfDate(s.LastPlaybackCheckInDate);
        const pos = ticksToMs(s.PlayState?.PositionTicks);
        const at = clock.observe(s.Id, rep, mid);
        if (rep !== undefined && rep !== prev?.rep) {
          const gap = prev ? rep - prev.rep : undefined;
          const expected = prev && !s.PlayState?.IsPaused ? prev.pos + (at - prev.at) : undefined;
          console.log(
            `${new Date(now).toISOString()} report: ${s.NowPlayingItem.Name} pos ${(pos / 1000).toFixed(1)}s ${s.PlayState?.IsPaused ? "paused" : "playing"}` +
              `${gap !== undefined ? ` gap ${(gap / 1000).toFixed(1)}s` : ""}${expected !== undefined ? ` drift vs wall clock ${pos - expected >= 0 ? "+" : ""}${pos - expected} ms` : ""}` +
              ` seen ${now - rep} ms after its stamp, offset ${clock.offsetMs()} ms`,
          );
        }
        prev = rep === undefined ? prev : { rep, pos, at };
      }
    } catch (e) {
      console.log(`${new Date().toISOString()} ${e instanceof Error ? e.message : "failed"}`);
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  if (pushes.length) console.log(`websocket: ${pushes.length} Sessions pushes, about every ${(((pushes.at(-1)! - pushes[0]!) / Math.max(1, pushes.length - 1)) / 1000).toFixed(1)} s`);
  console.log(`median report gap: ${clock.intervalMs() === undefined ? "n/a (fewer than two reports seen)" : `${clock.intervalMs()! / 1000} s`}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) await main();
