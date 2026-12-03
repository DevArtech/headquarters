/**
 * Whether a canvas is open, read by the frame loops outside React. The graph is hidden behind it then (not unmounted, so
 * the orb keeps its WebGL context: a lost one drops it to 2D until a reload), drift stops (it queries every node each
 * frame), and the graph's orb runs at about 20 fps. G.A.R.T.H. himself shows in the corner as an orb of his own.
 */
export const miniview = {
  on: false,
  /** The 3D graph's: where its orb is on screen now, centre and the size of a standalone orb's box, or null. */
  locate: null as null | (() => OrbSpot | null),
  /** Where the orb was as the canvas opened, for the corner orb to fly in from; taken once, by that orb. */
  from: null as OrbSpot | null,
};
export const ORB_MINI_FRAME_MS = 50;

export interface OrbSpot { x: number; y: number; size: number }

/** Where G.A.R.T.H.'s orb is visibly on screen now, or null when it's off the screen or hidden. */
export function orbOnScreen(): OrbSpot | null {
  let spot: OrbSpot | null = null;
  if (miniview.locate) spot = miniview.locate();
  else {
    const el = document.querySelector(".graph .hub .orb, .lite-stage .orb");
    const r = el?.getBoundingClientRect();
    if (r && r.width > 0) spot = { x: r.left + r.width / 2, y: r.top + r.height / 2, size: r.width };
  }
  if (!spot) return null;
  const inside = spot.x > 0 && spot.y > 0 && spot.x < innerWidth && spot.y < innerHeight;
  return inside ? spot : null;
}
