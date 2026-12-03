import type { Snapshot } from "@hq/protocol";
import { buildSpace, lastUntangle, type RunMemory } from "./space";

/** The 3D layout off the page's thread: a big graph takes a second or so to untangle on a phone. */
self.onmessage = (e: MessageEvent<{ id: number; snapshot: Snapshot; memory?: RunMemory }>) => {
  const t0 = performance.now();
  const { points, lines, clouds } = buildSpace(e.data.snapshot, e.data.memory);
  (self as unknown as Worker).postMessage({ id: e.data.id, points, lines, clouds, ms: performance.now() - t0, untangle: lastUntangle });
};
