import { parentIdsOf, type Agent, type Outpost, type Snapshot, type Task } from "@hq/protocol";
import { buildClouds } from "./clusters";
import {
  HUB, OUTPOST_HEX, OUTPOST_LABEL, agentBody, bodiesOverlap, cloudBodies, cloudLabelSize, hubBodies, lineHits, linesClash, outpostBodies, polyDist, rect,
  strayOf, taskBody, taskLabelBody, taskLabelSize, type Body, type Line,
} from "./rules";
import type { Pt } from "./clearance";

/**
 * Where everything on the graph goes, and which lines can be drawn. Every item (a cloud, an outpost, HQ's own sessions) gets
 * a wedge of its own around G.A.R.T.H., and stays inside it. A wedge is convex and these don't overlap, so whatever is drawn
 * inside one can't touch what's inside another: most of the rules hold by construction, and only lines between clouds
 * are ever really in question. Within a cloud, tasks sit in rows by how many steps they are from a task G.A.R.T.H.
 * started, nearest first: its lines reach only the front row, from in front, and a link joins only neighbouring rows or
 * two tasks in one, so ordering the rows is what stops lines crossing. Whatever still breaks a rule is hidden.
 *
 * All of it depends only on which tasks exist and how they're linked, never on their status, so a status change can't
 * move anything or change which lines are hidden. It's deterministic: there's no clock and no randomness in here.
 */

const DOT = { open: 6, closed: 4.5 };
const PAD = { open: 46, closed: 26 };
/** Room between tasks: along a row, and between rows. */
const SLOT = { open: 90, closed: 25 };
/** The least between rows; further where a link has to slant, since a slanted line skims the row's other tasks. */
const ROW = { open: 56, closed: 26 };
const SLANT = { open: 0.7, closed: 0.85 };
/** How far back a task sits from others in its row that it's linked to, so the line between them clears the ones in between. */
const STAGGER = { open: 62, closed: 34 };
/** How far a row bows back from G.A.R.T.H. at its ends, for the row's width: its tasks stay in plain sight of the hub. */
const BOW = 0.22;

// the bottom of the screen belongs to G.A.R.T.H.'s label and the command line: nothing goes round there
const ARC_FROM = (136 / 180) * Math.PI;
const ARC_TO = (404 / 180) * Math.PI;
// gathered at the upper right while there are few of them
const PREFER = (320 / 180) * Math.PI;
const GAP = 0.05;
const MAX_SPARE = 0.12;
const RING = 225;
const RING_GROWS = 1.06;
/** How far anything else may be turned aside to make room for an open cloud, before that cloud moves further out instead. */
const MOST_TURNED = 170;
const OUTPOST_AT = 340;
const SESSIONS_AT = 330;
const HUB_CLEAR = 16;
const LABEL_GAP = 8;

// a card is 200×84, stays upright while its row turns with the angle, and two of them can each drift 7px: this far apart clears at any angle
const CARD_ROW = 240;
const CARD_COL = 240;
const TITLE_LENGTHS = [24, 16, 10];

const rotate = (p: Pt, a: number): Pt => ({ x: p.x * Math.cos(a) - p.y * Math.sin(a), y: p.x * Math.sin(a) + p.y * Math.cos(a) });
const add = (p: Pt, q: Pt): Pt => ({ x: p.x + q.x, y: p.y + q.y });

/** Andrew's monotone chain. */
export function convexHull(pts: Pt[]): Pt[] {
  const s = [...pts].sort((a, b) => a.x - b.x || a.y - b.y);
  const cross = (o: Pt, a: Pt, b: Pt) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  const half = (list: Pt[]) => {
    const h: Pt[] = [];
    for (const p of list) {
      while (h.length >= 2 && cross(h[h.length - 2], h[h.length - 1], p) <= 0) h.pop();
      h.push(p);
    }
    return h.slice(0, -1);
  };
  return [...half(s), ...half([...s].reverse())];
}

export const shortTitle = (title: string, most = 24) => (title.length > most ? title.slice(0, most - 1) + "…" : title);

export type LineSpec = { id: string; source: string; target: string; tier: number };

type CloudSketch = {
  id: string;
  name: string;
  tasks: Task[];
  /** Each task's row, its place along it in units of SLOT, and whether it's staggered back. */
  seat: Map<string, { row: number; y: number; back: number }>;
  /** Where each row starts, along the cloud's axis. */
  rowAt: { open: number[]; closed: number[] };
  span: number;
};

/** A task's line from G.A.R.T.H. may come and go with its parents' status, if it was saved before fromOperator: room is kept for it either way. */
export const mayHaveHubLine = (t: Pick<Task, "fromOperator">, parents: unknown[]) => !parents.length || (t.fromOperator ?? true);

/** Order clouds around the ring so ones whose tasks led to each other sit side by side: oldest first, then the closest kin. */
function chain<C extends { id: string; tasks: Task[] }>(clouds: C[], tasks: Task[]): C[] {
  const home = new Map(clouds.flatMap((c) => c.tasks.map((t) => [t.id, c.id] as const)));
  const kin = new Map<string, number>();
  const pair = (a: string, b: string) => (a < b ? `${a}\0${b}` : `${b}\0${a}`);
  for (const t of tasks) for (const p of parentIdsOf(t)) {
    const a = home.get(t.id), b = home.get(p);
    if (a && b && a !== b) kin.set(pair(a, b), (kin.get(pair(a, b)) ?? 0) + 1);
  }
  const left = [...clouds].sort((a, b) => a.tasks[0].createdAt - b.tasks[0].createdAt || a.id.localeCompare(b.id));
  const out: C[] = [];
  while (left.length) {
    const last = out.at(-1);
    let pick = 0, best = 0;
    if (last) left.forEach((c, i) => {
      const w = kin.get(pair(last.id, c.id)) ?? 0;
      if (w > best) (best = w), (pick = i);
    });
    out.push(left.splice(pick, 1)[0]);
  }
  return out;
}

/** The closest points to `want` that keep their order and stay at least 1 apart (isotonic regression, by pooling). */
function spread(want: number[]): number[] {
  const pools: Array<{ sum: number; n: number }> = [];
  want.forEach((w, i) => {
    pools.push({ sum: w - i, n: 1 });
    while (pools.length > 1 && pools[pools.length - 2].sum / pools[pools.length - 2].n > pools[pools.length - 1].sum / pools[pools.length - 1].n) {
      const top = pools.pop()!;
      pools[pools.length - 1].sum += top.sum;
      pools[pools.length - 1].n += top.n;
    }
  });
  const out: number[] = [];
  for (const p of pools) for (let k = 0; k < p.n; k++) out.push(p.sum / p.n + out.length);
  return out;
}

/**
 * Seat a cloud's tasks in rows. `front` are the tasks with a line coming in from G.A.R.T.H. or an outpost: they make the
 * first row (with nothing linked to the hub, the ones the cloud starts from), and the rest sit as many rows back as they
 * are steps from it, so a link only ever joins neighbouring rows, or two tasks in one. Rows are then ordered to keep lines
 * from crossing (the classic sweep: each task moves towards the average of its neighbours in the next row, then neighbours
 * swap if that helps), and spaced so a line runs as straight down the cloud as it can.
 */
function seats(ids: string[], links: Array<{ a: string; b: string; weight: number }>, front: Set<string>, pull: Map<string, number>, judge: (seat: CloudSketch["seat"], span: number) => Verdict) {
  const near = new Map(ids.map((id) => [id, [] as Array<{ to: string; weight: number }>]));
  for (const l of links) {
    near.get(l.a)!.push({ to: l.b, weight: l.weight });
    near.get(l.b)!.push({ to: l.a, weight: l.weight });
  }
  const rowOf = new Map<string, number>();
  const walk = (start: string[]) => {
    for (const id of start) if (!rowOf.has(id)) rowOf.set(id, 0);
    for (let frontier = start.filter((id) => rowOf.get(id) === 0); frontier.length; ) {
      const next: string[] = [];
      for (const id of frontier) for (const { to } of near.get(id)!) if (!rowOf.has(to)) rowOf.set(to, rowOf.get(id)! + 1), next.push(to);
      frontier = next;
    }
  };
  walk(ids.filter((id) => front.has(id)));
  for (const id of ids) if (!rowOf.has(id)) walk([id]); // a part of the cloud nothing links to the hub: from its oldest
  const count = Math.max(...ids.map((id) => rowOf.get(id)!)) + 1;

  // start from a walk down each branch, so the rows begin with branches together
  const rows: string[][] = Array.from({ length: count }, () => []);
  const seen = new Set<string>();
  const visit = (id: string) => {
    if (seen.has(id)) return;
    seen.add(id);
    rows[rowOf.get(id)!].push(id);
    for (const { to } of near.get(id)!) visit(to);
  };
  for (const id of ids) if (rowOf.get(id) === 0) visit(id);
  for (const id of ids) visit(id);

  const place = new Map<string, number>();
  const index = () => rows.forEach((r) => r.forEach((id, i) => place.set(id, i)));
  const between: Array<Array<{ a: string; b: string; weight: number }>> = Array.from({ length: count }, () => []);
  const within: Array<{ a: string; b: string; weight: number }> = [];
  for (const l of links) {
    const ra = rowOf.get(l.a)!, rb = rowOf.get(l.b)!;
    if (ra === rb) within.push(l);
    else if (ra < rb) between[ra].push(l);
    else between[rb].push({ a: l.b, b: l.a, weight: l.weight });
  }
  const cost = () => {
    let n = 0;
    for (const links of between) for (let i = 0; i < links.length; i++) for (let j = i + 1; j < links.length; j++) {
      const l = links[i], m = links[j];
      if ((place.get(l.a)! - place.get(m.a)!) * (place.get(l.b)! - place.get(m.b)!) < 0) n += l.weight * m.weight;
    }
    for (const l of within) n += (Math.abs(place.get(l.a)! - place.get(l.b)!) - 1) * l.weight * 2;
    // something linked beyond the cloud belongs at the end of its row nearest that
    for (const [id, p] of pull) n += Math.abs(p) * 2 * (p > 0 ? rows[rowOf.get(id)!].length - 1 - place.get(id)! : place.get(id)!);
    return n;
  };
  const centre = (id: string, row: number, r: string[]) => {
    let sum = 0, w = 0;
    for (const { to, weight } of near.get(id)!) if (rowOf.get(to) === row) {
      const size = rows[row].length;
      sum += ((place.get(to)! + 0.5) / size) * r.length * weight;
      w += weight;
    }
    const p = pull.get(id) ?? 0;
    if (p) return p > 0 ? r.length * 2 : -r.length;
    return w ? sum / w : place.get(id)! + 0.5;
  };
  index();
  let least = cost(), kept = rows.map((r) => [...r]);
  const remember = () => {
    const c = cost();
    if (c < least) (least = c), (kept = rows.map((r) => [...r]));
  };
  // big clouds get fewer rounds: their cost grows with the square of their links, and this runs on the page's main thread
  const rounds = links.length > 150 ? 3 : 8;
  for (let round = 0; round < rounds && least > 0; round++) {
    for (const [from, step] of [[1, 1], [count - 2, -1]] as const) {
      for (let r = from; r >= 0 && r < count; r += step) {
        const keys = new Map(rows[r].map((id) => [id, centre(id, r - step, rows[r])]));
        rows[r].sort((a, b) => keys.get(a)! - keys.get(b)! || place.get(a)! - place.get(b)!);
        rows[r].forEach((id, i) => place.set(id, i));
      }
      remember();
    }
  }
  rows.forEach((r, i) => (rows[i] = kept[i]));
  index();
  // neighbours swap wherever that uncrosses something, within what's fair to spend on the page's main thread
  let swaps = Math.floor(800_000 / Math.max(1, links.length ** 2));
  for (let pass = 0, improved = true; pass < 6 && improved && least > 0; pass++) {
    improved = false;
    for (const r of rows) for (let i = 0; i + 1 < r.length && swaps > 0; i++, swaps--) {
      [r[i], r[i + 1]] = [r[i + 1], r[i]];
      place.set(r[i], i), place.set(r[i + 1], i + 1);
      const c = cost();
      if (c < least) (least = c), (improved = true);
      else {
        [r[i], r[i + 1]] = [r[i + 1], r[i]];
        place.set(r[i], i), place.set(r[i + 1], i + 1);
      }
    }
  }

  // two linked tasks in one row: every other one sits back from the row, so the line between clears what's between them
  const back = new Map<string, number>();
  const sameRow = new Map<string, string[]>();
  for (const l of within) {
    sameRow.set(l.a, [...(sameRow.get(l.a) ?? []), l.b]);
    sameRow.set(l.b, [...(sameRow.get(l.b) ?? []), l.a]);
  }
  for (const id of ids) {
    if (back.has(id) || !sameRow.has(id)) continue;
    back.set(id, 0);
    for (const queue = [id]; queue.length; ) {
      const here = queue.shift()!;
      for (const to of sameRow.get(here)!) if (!back.has(to)) back.set(to, 1 - back.get(here)!), queue.push(to);
    }
  }
  /** The seats the rows make as they stand: along each row, as near as can be to what they're linked to, a sweep at a time. */
  const finished = () => {
    const y = new Map<string, number>();
    for (const r of rows) r.forEach((id, i) => y.set(id, i - (r.length - 1) / 2));
    for (let sweep = 0; sweep < 8; sweep++) {
      const order = sweep % 2 ? [...rows].reverse() : rows;
      for (const r of order) {
        const want = r.map((id) => {
          let sum = 0, w = 0;
          for (const { to, weight } of near.get(id)!) if (rowOf.get(to) !== rowOf.get(id)) (sum += y.get(to)! * weight), (w += weight);
          return w ? sum / w : y.get(id)!;
        });
        spread(want).forEach((v, i) => y.set(r[i], v));
      }
    }
    const ys = [...y.values()];
    const mid = (Math.min(...ys) + Math.max(...ys)) / 2;
    const seat = new Map(ids.map((id) => [id, { row: rowOf.get(id)!, y: y.get(id)! - mid, back: back.get(id) ?? 0 }]));
    return { seat, span: Math.max(...ys) - mid };
  };

  // the sweep only counts crossings: with real geometry, tasks next to a line that would have to hide try trading places
  let best = finished();
  let judged = judge(best.seat, best.span);
  for (let tries = judged.tries; tries > 0 && judged.score > 0; ) {
    let improved = false;
    for (const id of judged.blamed) {
      const r = rows[rowOf.get(id)!];
      for (const side of [-1, 1]) {
        const i = r.indexOf(id), j = i + side;
        if (j < 0 || j >= r.length || tries <= 0) continue;
        [r[i], r[j]] = [r[j], r[i]];
        const next = finished();
        const verdict = judge(next.seat, next.span);
        tries--;
        if (verdict.score < judged.score) (best = next), (judged = verdict), (improved = true);
        else [r[i], r[j]] = [r[j], r[i]];
        if (improved) break;
      }
      if (improved) break;
    }
    if (!improved) break;
  }
  return best;
}

type Verdict = { score: number; blamed: string[]; tries: number };

/** What a cloud's lines would come to on their own, seen from G.A.R.T.H. in front of it: what they lose by hiding, and whose fault that is. */
function judgeCloud(ids: string[], specs: Array<LineSpec & { stray: number; side: number }>, links: Array<{ a: string; b: string }>) {
  const lost = [100, 100, 40, 30, 20];
  const ahead = -(RING + PAD.closed);
  const size = specs.length * (specs.length + ids.length);
  const tries = Math.min(160, Math.floor(800_000 / Math.max(size, 1)));
  const stray = strayOf("task");
  return (seat: CloudSketch["seat"], span: number): Verdict => {
    const sketch = { seat, span, rowAt: { closed: rowStarts(seat, links, "closed"), open: [] } } as unknown as CloudSketch;
    const at = new Map(ids.map((id) => [id, localPoint(sketch, id, false)]));
    const bodies = ids.map((id) => taskBody(id, "", at.get(id)!, DOT.closed));
    const shown: Line[] = [];
    const blamed = new Set<string>();
    let score = 0;
    for (const spec of specs) {
      const from = { x: spec.side ? ahead / 2 : ahead, y: spec.side * (span * SLOT.closed + 100) };
      const a = at.get(spec.source) ?? from, b = at.get(spec.target) ?? from;
      const line: Line = { id: spec.id, source: spec.source, target: spec.target, a, b, strayA: at.has(spec.source) ? stray : spec.stray, strayB: at.has(spec.target) ? stray : spec.stray };
      const over = bodies.filter((o) => lineHits(line, o));
      const across = over.length ? [] : shown.filter((m) => linesClash(line, m));
      if (!over.length && !across.length) {
        shown.push(line);
        continue;
      }
      score += lost[spec.tier];
      if (at.has(spec.source)) blamed.add(spec.source);
      if (at.has(spec.target)) blamed.add(spec.target);
      for (const o of over) blamed.add(o.id);
      for (const m of across) if (at.has(m.target)) blamed.add(m.target);
    }
    return { score, blamed: [...blamed], tries };
  };
}

/** A task's place in a cloud that points along +x, away from G.A.R.T.H. */
function localPoint(c: CloudSketch, id: string, open: boolean): Pt {
  const { row, y, back } = c.seat.get(id)!;
  const mode = open ? "open" : "closed";
  const half = c.span || 1;
  return { x: c.rowAt[mode][row] + back * STAGGER[mode] + BOW * half * SLOT[mode] * (y / half) ** 2, y: y * SLOT[mode] };
}

/** Where each row starts: as close as the links between it and the last will allow without skimming anything. */
function rowStarts(seat: CloudSketch["seat"], links: Array<{ a: string; b: string }>, mode: "open" | "closed"): number[] {
  const rows = Math.max(0, ...[...seat.values()].map((s) => s.row)) + 1;
  const slant = new Array<number>(rows).fill(0);
  const staggered = new Array<boolean>(rows).fill(false);
  for (const s of seat.values()) if (s.back) staggered[s.row] = true;
  for (const { a, b } of links) {
    const p = seat.get(a)!, q = seat.get(b)!;
    if (p.row !== q.row) slant[Math.min(p.row, q.row)] = Math.max(slant[Math.min(p.row, q.row)], Math.abs(p.y - q.y) * SLOT[mode]);
  }
  const at = [0];
  for (let r = 0; r + 1 < rows; r++) at.push(at[r] + Math.max(ROW[mode], slant[r] * SLANT[mode]) + (staggered[r] ? STAGGER[mode] : 0));
  return at;
}

type Fit = { angle: number; dist: number; lo: number; hi: number; far: number };

type Item = {
  id: string;
  /** Everything of it, relative to its anchor, for an anchor this far round from the hub. */
  outline(angle: number, open: boolean): Pt[];
  /** How far in from its anchor it reaches. */
  near(open: boolean): number;
  /** The nearest its anchor goes, however much room there is. */
  least: number;
};

/** Where a label goes: along `dir` from the anchor, as far as it takes to clear what's already there. */
function labelBeyond(pts: Pt[], w: number, h: number, angle: number): Pt {
  const ux = Math.cos(angle), uy = Math.sin(angle);
  const farthest = Math.max(...pts.map((p) => p.x * ux + p.y * uy));
  for (let t = farthest; ; t += 5) {
    const c = { x: ux * t, y: uy * t };
    if (polyDist(rect(c.x, c.y, w, h), pts) >= LABEL_GAP) return c;
  }
}

function fitItem(item: Item, angle: number, ring: number, open: boolean, least = 0): Fit {
  const shape = convexHull(item.outline(angle, open));
  const ux = Math.cos(angle), uy = Math.sin(angle);
  let dist = Math.max(item.least, ring + item.near(open), least);
  while (polyDist(shape.map((p) => ({ x: p.x + ux * dist, y: p.y + uy * dist })), HUB.all) < HUB_CLEAR) dist += 12;
  let lo = 0, hi = 0, far = 0;
  for (const p of shape) {
    const q = rotate({ x: p.x + ux * dist, y: p.y + uy * dist }, -angle);
    const a = Math.atan2(q.y, q.x);
    if (a < lo) lo = a;
    if (a > hi) hi = a;
    far = Math.max(far, Math.hypot(q.x, q.y));
  }
  return { angle, dist, lo, hi, far };
}

/** The items side by side from `start`, each as close to the last as it will go. */
function sweep(items: Item[], start: number, ring: number, gap: number) {
  const fits: Fit[] = [];
  let a = start;
  for (const item of items) {
    let fit = fitItem(item, a + 0.2, ring, false);
    for (let k = 0; k < 2; k++) fit = fitItem(item, a - fit.lo, ring, false);
    fits.push(fit);
    a = fit.angle + fit.hi + gap;
  }
  return { fits, end: items.length ? a - gap : start };
}

/** All closed: the nearest ring that fits, gathered around where they're preferred. */
function allClosed(items: Item[]) {
  const arc = ARC_TO - ARC_FROM;
  const tightAt = (ring: number) => sweep(items, ARC_FROM, ring, GAP);
  // the ring's size, found by halving: the further out, the less of the arc each item takes
  let ring = RING, tight = tightAt(ring);
  if (tight.end - ARC_FROM > arc) {
    let lo = RING, hi = RING;
    do (lo = hi), (hi *= 1.5), (tight = tightAt(hi)); while (tight.end - ARC_FROM > arc && hi < RING * 1000);
    for (let k = 0; k < 6; k++) {
      const mid = (lo + hi) / 2, trial = tightAt(mid);
      if (trial.end - ARC_FROM > arc) lo = mid;
      else (hi = mid), (tight = trial);
    }
    ring = hi;
  }
  const used = tight.end - ARC_FROM;
  const spare = Math.max(0, Math.min(MAX_SPARE, (arc - used) / Math.max(items.length, 1)));
  const total = used + spare * Math.max(items.length - 1, 0);
  const start = Math.max(ARC_FROM, Math.min(ARC_TO - total, PREFER - total / 2));
  const spaced = sweep(items, start, ring, GAP + spare);
  // an item's size depends a little on where it lands: if that tipped it over, the tight version still fits
  return { ring, fits: spaced.end <= ARC_TO ? spaced.fits : tight.fits };
}

/**
 * One cloud open: it grows where it sits, away from the hub, and the others turn aside only as far as they need to,
 * keeping their shape and distance, so what's inside them stays exactly as clean as it was. Rather than push them far,
 * the open cloud sits further out, where it spans less: opening one mustn't send everything else flying.
 */
function oneOpen(items: Item[], closed: { ring: number; fits: Fit[] }, k: number): Fit[] {
  const fits = closed.fits;
  const before = k ? fits[k - 1].angle + fits[k - 1].hi - (fits[0].angle + fits[0].lo) + GAP : 0;
  const after = k + 1 < fits.length ? fits[fits.length - 1].angle + fits[fits.length - 1].hi - (fits[k + 1].angle + fits[k + 1].lo) + GAP : 0;
  const room = ARC_TO - ARC_FROM - before - after;
  const arrange = (ring: number) => {
    let mine = fitItem(items[k], fits[k].angle, ring, true);
    if (mine.hi - mine.lo > room) return null; // the arc can't hold it this close in
    const angle = Math.max(ARC_FROM + before - mine.lo, Math.min(ARC_TO - after - mine.hi, fits[k].angle));
    mine = fitItem(items[k], angle, ring, true);
    const out: Fit[] = [...fits];
    out[k] = mine;
    let furthest = 0;
    const turned = (i: number, fit: Fit) => {
      out[i] = fit;
      furthest = Math.max(furthest, Math.abs(fit.angle - fits[i].angle) * fit.far); // at its far end, which moves the most
    };
    let edge = mine.angle + mine.hi + GAP;
    for (let i = k + 1; i < fits.length; i++) {
      let fit = fitItem(items[i], fits[i].angle, closed.ring, false, fits[i].dist);
      if (fits[i].angle + fit.lo < edge) for (let t = 0; t < 2; t++) fit = fitItem(items[i], edge - fit.lo, closed.ring, false, fits[i].dist);
      turned(i, fit);
      edge = fit.angle + fit.hi + GAP;
    }
    edge = mine.angle + mine.lo - GAP;
    for (let i = k - 1; i >= 0; i--) {
      let fit = fitItem(items[i], fits[i].angle, closed.ring, false, fits[i].dist);
      if (fits[i].angle + fit.hi > edge) for (let t = 0; t < 2; t++) fit = fitItem(items[i], edge - fit.hi, closed.ring, false, fits[i].dist);
      turned(i, fit);
      edge = fit.angle + fit.lo - GAP;
    }
    return { out, furthest };
  };
  let ring = closed.ring;
  let best = arrange(ring);
  for (let tries = 0; (!best || best.furthest > MOST_TURNED) && tries < 80; tries++) {
    ring *= RING_GROWS;
    const next = arrange(ring);
    if (next && (!best || next.furthest < best.furthest)) best = next;
    if (next && tries > 24) break; // as far out as is worth going for this: the camera is following it, and everything else has to fit too
  }
  return best?.out ?? fits;
}

export type PlacedCloud = { at: Pt; outline: string; hull: Pt[]; half: number; top: number; bottom: number; labelAt: Pt; label: { w: number; h: number } };
export type PlacedLabel = { text: string; x: number; y: number; w: number; h: number; tucked: boolean };
export type Placed = {
  at: Map<string, Pt>;
  clouds: Map<string, PlacedCloud>;
  outpostLabels: Map<string, Pt>;
  taskLabels: Map<string, PlacedLabel>;
  hidden: Set<string>;
};

export type Plan = {
  clouds: Array<{ id: string; name: string }>;
  cloudOf(taskId: string): string;
  state(open: string | null): Placed;
};

function structureKey(s: Snapshot, remote: Outpost[], orphans: Agent[]): string {
  const byId = new Map(s.tasks.map((t) => [t.id, t]));
  return JSON.stringify([
    remote.map((o) => [o.id, o.name]),
    orphans.map((a) => [a.id, a.outpostId, a.lane]),
    s.tasks.map((t) => [
      t.id, t.topic ?? "", t.createdAt, parentIdsOf(t).filter((p) => byId.has(p)), t.fromOperator ?? null, t.outpostId,
      shortTitle(t.title ?? ""),
    ]),
  ]);
}

/** The outposts on the HQ machine are part of it, and have no node of their own. */
export function machines(s: Snapshot) {
  const home = s.outposts.find((o) => o.embedded);
  const onHq = (o: Outpost) => !!o.embedded || (!!home && o.hostname === home.hostname);
  const remote = s.outposts.filter((o) => !onHq(o)).sort((a, b) => a.name.localeCompare(b.name));
  const orphan = (a: Agent) => !a.taskId || !s.tasks.some((t) => t.id === a.taskId);
  const here = new Set(s.outposts.map((o) => o.id));
  const orphans = (s.agents ?? []).filter((a) => orphan(a) && here.has(a.outpostId));
  const hqIds = new Set(s.outposts.filter(onHq).map((o) => o.id));
  return { home, remote, orphans, hqIds };
}

let memo: { key: string; plan: Plan } | null = null;

export function planFor(s: Snapshot): Plan {
  const { remote, orphans, hqIds } = machines(s);
  const key = structureKey(s, remote, orphans);
  if (memo?.key !== key) memo = { key, plan: makePlan(s, remote, orphans, hqIds) };
  return memo.plan;
}

function makePlan(s: Snapshot, remote: Outpost[], orphans: Agent[], hqIds: Set<string>): Plan {
  const byId = new Map(s.tasks.map((t) => [t.id, t]));
  const parentsOf = (t: Task) => parentIdsOf(t).filter((id) => byId.has(id));
  const remoteIds = new Set(remote.map((o) => o.id));
  const viaOf = (t: Task) => (remoteIds.has(t.outpostId) ? t.outpostId : "hq");
  const groups = chain(buildClouds(s.tasks), s.tasks);
  const cloudOf = new Map(groups.flatMap((c) => c.tasks.map((t) => [t.id, c.id] as const)));

  // ── the order around the ring: clouds kin to kin, each outpost beside what's its own. A cloud that is all one outpost's work
  // goes with it, ahead of any cloud shared with others however many tasks that has, so a new task in a shared cloud can't
  // pull an outpost away from its own. Failing that, it goes by the cloud it does most for ──
  const ring: string[] = groups.map((c) => CLOUD + c.id);
  for (const o of remote) {
    const own = groups.filter((c) => c.tasks.every((t) => t.outpostId === o.id));
    for (const c of own.slice(1)) {
      ring.splice(ring.indexOf(CLOUD + c.id), 1);
      ring.splice(ring.indexOf(CLOUD + own[0].id) + 1, 0, CLOUD + c.id);
    }
    const load = new Map<string, number>();
    for (const t of s.tasks) if (t.outpostId === o.id) load.set(cloudOf.get(t.id)!, (load.get(cloudOf.get(t.id)!) ?? 0) + 1);
    const best = own[0] ?? groups.reduce<(typeof groups)[number] | null>((b, c) => ((load.get(c.id) ?? 0) > (b ? load.get(b.id) ?? 0 : 0) ? c : b), null);
    if (best) ring.splice(ring.indexOf(CLOUD + best.id), 0, o.id);
    else ring.unshift(o.id);
  }
  const hqSessions = orphans.filter((a) => hqIds.has(a.outpostId));
  if (hqSessions.length) ring.push(SESSIONS);
  const ringIndex = new Map(ring.map((id, i) => [id, i]));
  const placeOf = (id: string) => ringIndex.get(remoteIds.has(id) ? id : id === "hq" ? "" : CLOUD + cloudOf.get(id)) ?? -1;

  // ── the lines, in the order they get to keep their place: G.A.R.T.H. to its outposts always, then what shows how the
  // work flowed (a task's first parent, or the hub if it has none), then the operator's own link to a task that also has a
  // parent and a first parent in the next cloud round, then one further round (a long line across the graph blocks many
  // others, so it waits until they're in), then any further parents ──
  const ringCloud = new Map(groups.map((g, i) => [g.id, i]));
  const parentTier = (p: string, t: string) => {
    const gap = Math.abs(ringCloud.get(cloudOf.get(p)!)! - ringCloud.get(cloudOf.get(t)!)!);
    return gap === 0 ? 1 : gap === 1 ? 2 : 3;
  };
  const specs: LineSpec[] = [
    ...remote.map((o) => ({ id: `hq-${o.id}`, source: "hq", target: o.id, tier: 0 })),
    ...orphans.map((a) => {
      const from = remoteIds.has(a.outpostId) ? a.outpostId : "hq";
      return { id: `${from}-${a.id}`, source: from, target: a.id, tier: 1 };
    }),
    ...groups.flatMap((g) => g.tasks).sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id)).flatMap((t) => {
      const parents = parentsOf(t);
      const out: LineSpec[] = parents.map((p, i) => ({ id: `${p}-${t.id}`, source: p, target: t.id, tier: i === 0 ? parentTier(p, t.id) : 4 }));
      if (mayHaveHubLine(t, parents)) out.push({ id: `${viaOf(t)}-${t.id}`, source: viaOf(t), target: t.id, tier: parents.length ? 2 : 1 });
      return out;
    }),
  ].sort((a, b) => a.tier - b.tier); // a stable sort: each tier stays oldest first

  // ── each cloud's rows ──
  const clouds: CloudSketch[] = groups.map((g) => {
    const ids = g.tasks.map((t) => t.id);
    const mine = new Set(ids);
    const links = g.tasks.flatMap((t) => parentsOf(t).flatMap((p, i) => (mine.has(p) ? [{ a: p, b: t.id, weight: i === 0 ? 2 : 1 }] : [])));
    const front = new Set(g.tasks.filter((t) => mayHaveHubLine(t, parentsOf(t))).map((t) => t.id));
    // tasks linked beyond the cloud sit at the side that's nearest what they're linked to
    const pull = new Map<string, number>();
    const here = ringIndex.get(CLOUD + g.id)!;
    for (const t of g.tasks) {
      let p = 0;
      for (const q of parentsOf(t)) if (!mine.has(q)) p += Math.sign(placeOf(q) - here);
      for (const c of s.tasks) if (!mine.has(c.id) && parentsOf(c).includes(t.id)) p += Math.sign(placeOf(c.id) - here);
      if (viaOf(t) !== "hq" && front.has(t.id)) p += Math.sign(placeOf(viaOf(t)) - here);
      if (p) pull.set(t.id, p);
    }
    const own = specs.flatMap((l) => {
      const a = mine.has(l.source), b = mine.has(l.target);
      if (a && b) return [{ ...l, stray: 0, side: 0 }];
      // a line in from G.A.R.T.H. or an outpost, which sits off to whichever side of the cloud it is on the ring
      if (b && l.source === "hq") return [{ ...l, stray: 0, side: 0 }];
      if (b && remoteIds.has(l.source)) return [{ ...l, stray: strayOf("outpost"), side: Math.sign(placeOf(l.source) - here) }];
      return [];
    });
    const { seat, span } = seats(ids, links, front, pull, judgeCloud(ids, own, links));
    return { id: g.id, name: g.name, tasks: g.tasks, seat, span, rowAt: { open: rowStarts(seat, links, "open"), closed: rowStarts(seat, links, "closed") } };
  });
  const sketchOf = new Map(clouds.map((c) => [c.id, c]));

  // ── what a cloud, an outpost or a block of sessions is, at any angle ──
  const hulls = new Map<string, Pt[]>();
  const hullOf = (c: CloudSketch, open: boolean) => {
    const k = `${c.id}|${open}`;
    if (!hulls.has(k)) {
      const pad = PAD[open ? "open" : "closed"];
      const samples = c.tasks.flatMap((t) => {
        const p = localPoint(c, t.id, open);
        return Array.from({ length: 20 }, (_, i) => ({ x: p.x + Math.cos((i / 20) * Math.PI * 2) * pad, y: p.y + Math.sin((i / 20) * Math.PI * 2) * pad }));
      });
      hulls.set(k, convexHull(samples));
    }
    return hulls.get(k)!;
  };
  const cloudOutline = (c: CloudSketch, angle: number, open: boolean) => {
    // to a tenth of a pixel, as it's handed to the page: what's decided here is about exactly what's drawn
    const hull = hullOf(c, open).map((p) => {
      const q = rotate(p, angle);
      return { x: +q.x.toFixed(1), y: +q.y.toFixed(1) };
    });
    const size = cloudLabelSize(c.name, c.tasks.length, open);
    const labelAt = labelBeyond(hull, size.w, size.h, angle);
    return { hull, labelAt, size };
  };
  const sessionsOf = (id: string) => orphans.filter((a) => (id === SESSIONS ? hqIds.has(a.outpostId) : a.outpostId === id));
  /** Session cards, in rows behind where they come from: relative to the anchor, for this angle. */
  const cards = (id: string, angle: number, first: number) => {
    const list = sessionsOf(id);
    const perRow = Math.max(1, Math.ceil(Math.sqrt(list.length) * 1.5));
    return list.map((a, i) => {
      const row = Math.floor(i / perRow);
      const count = Math.min(perRow, list.length - row * perRow);
      return { a, p: rotate({ x: first + row * CARD_ROW, y: ((i % perRow) - (count - 1) / 2) * CARD_COL }, angle) };
    });
  };
  /** An outpost's session cards, far enough behind it to clear its label, which sits on that side too. */
  const cardsBehind = (id: string, angle: number) => {
    const label = outpostLabelAt(angle);
    const box = rect(label.x, label.y, OUTPOST_LABEL.w, OUTPOST_LABEL.h);
    for (let first = 150; ; first += 15) {
      const placed = cards(id, angle, first);
      if (placed.every(({ p }) => polyDist(rect(p.x, p.y, 200, 84), box) >= LABEL_GAP + strayOf("outpost") + strayOf("agent"))) return placed;
    }
  };
  const items: Item[] = ring.map((id) => {
    if (id === SESSIONS) {
      return {
        id, least: SESSIONS_AT,
        near: () => 80,
        outline: (angle) => cards(id, angle, 0).flatMap(({ p }) => rect(p.x, p.y, 216, 100)),
      };
    }
    if (id.startsWith(CLOUD)) {
      const c = sketchOf.get(id.slice(CLOUD.length))!;
      return {
        id, least: 0,
        near: (open) => -Math.min(...hullOf(c, open).map((p) => p.x)),
        outline(angle, open) {
          const { hull, labelAt, size } = cloudOutline(c, angle, open);
          return [...hull, ...rect(labelAt.x, labelAt.y, size.w, size.h)];
        },
      };
    }
    return {
      id, least: OUTPOST_AT,
      near: () => OUTPOST_HEX + 24,
      outline(angle) {
        const label = outpostLabelAt(angle);
        return [
          ...rect(0, 0, OUTPOST_HEX * 2 + 8, OUTPOST_HEX * 2 + 8),
          ...rect(label.x, label.y, OUTPOST_LABEL.w, OUTPOST_LABEL.h),
          ...cardsBehind(id, angle).flatMap(({ p }) => rect(p.x, p.y, 216, 100)),
        ];
      },
    };
  });
  const closed = allClosed(items);

  const cached = new Map<string | null, Placed>();
  const state = (open: string | null): Placed => {
    const known = open !== null && sketchOf.has(open) ? open : null;
    const hit = cached.get(known);
    if (hit) return hit;
    const k = known === null ? -1 : ring.indexOf(CLOUD + known);
    const fits = k < 0 ? closed.fits : oneOpen(items, closed, k);
    const placed = build(known, fits, known === null ? null : state(null).hidden);
    cached.set(known, placed);
    return placed;
  };

  function build(openId: string | null, fits: Fit[], alreadyHidden: Set<string> | null): Placed {
    const at = new Map<string, Pt>([["hq", { x: 0, y: 0 }]]);
    const placedClouds = new Map<string, PlacedCloud>();
    const outpostLabels = new Map<string, Pt>();
    const bodies: Body[] = [...hubBodies()];
    const types = new Map<string, string>([["hq", "hq"]]);
    ring.forEach((id, i) => {
      const fit = fits[i];
      const anchor = { x: Math.cos(fit.angle) * fit.dist, y: Math.sin(fit.angle) * fit.dist };
      if (id === SESSIONS) {
        for (const { a, p } of cards(id, fit.angle, 0)) {
          const q = add(anchor, p);
          at.set(a.id, q);
          types.set(a.id, "agent");
          bodies.push(agentBody(a.id, q));
        }
      } else if (id.startsWith(CLOUD)) {
        const c = sketchOf.get(id.slice(CLOUD.length))!;
        const open = c.id === openId;
        const shape = cloudOutline(c, fit.angle, open);
        const { size } = shape;
        // the cloud's node is centred on all it covers, and the camera frames that box when the cloud opens
        const xs = [...shape.hull.map((p) => p.x), shape.labelAt.x - size.w / 2, shape.labelAt.x + size.w / 2];
        const ys = [...shape.hull.map((p) => p.y), shape.labelAt.y - size.h / 2, shape.labelAt.y + size.h / 2];
        const mid = { x: +((Math.min(...xs) + Math.max(...xs)) / 2).toFixed(1), y: +((Math.min(...ys) + Math.max(...ys)) / 2).toFixed(1) };
        const centre = add(anchor, mid);
        const hull = shape.hull.map((p) => ({ x: +(p.x - mid.x).toFixed(1), y: +(p.y - mid.y).toFixed(1) }));
        const labelAt = { x: shape.labelAt.x - mid.x, y: shape.labelAt.y - mid.y };
        placedClouds.set(c.id, {
          at: centre, hull,
          outline: "M" + hull.map((p) => `${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(" L") + " Z",
          half: Math.ceil(Math.max(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)) / 2) + 2,
          top: Math.min(...hull.map((p) => p.y)), bottom: Math.max(...hull.map((p) => p.y)), labelAt, label: size,
        });
        bodies.push(...cloudBodies(CLOUD + c.id, centre, hull, new Set(c.tasks.map((t) => t.id)), { ...labelAt, ...size }));
        for (const t of c.tasks) {
          const q = add(anchor, rotate(localPoint(c, t.id, open), fit.angle));
          at.set(t.id, q);
          types.set(t.id, "task");
          bodies.push(taskBody(t.id, CLOUD + c.id, q, DOT[open ? "open" : "closed"]));
        }
      } else {
        const label = outpostLabelAt(fit.angle);
        outpostLabels.set(id, label);
        at.set(id, anchor);
        types.set(id, "outpost");
        bodies.push(...outpostBodies(id, anchor, label));
        for (const { a, p } of cardsBehind(id, fit.angle)) {
          const q = add(anchor, p);
          at.set(a.id, q);
          types.set(a.id, "agent");
          bodies.push(agentBody(a.id, q));
        }
      }
    });

    // ── which lines can be drawn: in order, each only if it keeps every rule against what's already in ──
    const shown: Line[] = [];
    const hidden = new Set<string>();
    for (const spec of specs) {
      const a = at.get(spec.source), b = at.get(spec.target);
      if (!a || !b) continue;
      const line: Line = { id: spec.id, source: spec.source, target: spec.target, a, b, strayA: strayOf(types.get(spec.source)), strayB: strayOf(types.get(spec.target)) };
      const clean = spec.tier === 0 || (!alreadyHidden?.has(spec.id) && !bodies.some((o) => lineHits(line, o)) && !shown.some((m) => linesClash(line, m)));
      if (clean) shown.push(line);
      else hidden.add(spec.id);
    }

    // ── an open cloud's names: wherever one fits clear of every line and every name, shorter if it must, and otherwise only on hover ──
    const taskLabels = new Map<string, PlacedLabel>();
    if (openId) {
      const c = sketchOf.get(openId)!;
      const dot = DOT.open;
      const rows = [...c.tasks].sort((a, b) => c.seat.get(a.id)!.row - c.seat.get(b.id)!.row || c.seat.get(a.id)!.y - c.seat.get(b.id)!.y);
      for (const t of rows) {
        const q = at.get(t.id)!;
        let done: PlacedLabel | null = null;
        for (const most of TITLE_LENGTHS) {
          const text = shortTitle(t.title ?? "", most);
          const { w, h } = taskLabelSize(text);
          const near = dot + 7;
          const spots: Pt[] = [
            { x: 0, y: near + h / 2 }, { x: 0, y: -near - h / 2 },
            { x: near + 2 + w / 2, y: 0 }, { x: -near - 2 - w / 2, y: 0 },
            { x: near + w / 2, y: near + h / 2 }, { x: -near - w / 2, y: near + h / 2 },
            { x: near + w / 2, y: -near - h / 2 }, { x: -near - w / 2, y: -near - h / 2 },
          ];
          for (const spot of spots) {
            const body = taskLabelBody(t.id, CLOUD + openId, q, { ...spot, w, h });
            if (shown.some((l) => lineHits(l, body)) || bodies.some((o) => bodiesOverlap(o, body))) continue;
            done = { text, ...spot, w, h, tucked: false };
            bodies.push(body);
            break;
          }
          if (done) break;
        }
        const text = shortTitle(t.title ?? "");
        const { w, h } = taskLabelSize(text);
        taskLabels.set(t.id, done ?? { text, x: 0, y: dot + 7 + h / 2, w, h, tucked: true });
      }
    }

    return { at, clouds: placedClouds, outpostLabels, taskLabels, hidden };
  }

  return { clouds: clouds.map((c) => ({ id: c.id, name: c.name })), cloudOf: (id) => cloudOf.get(id)!, state };
}

const CLOUD = "cloud:";
const SESSIONS = "sessions:hq";

function outpostLabelAt(angle: number): Pt {
  return labelBeyond(rect(0, 0, OUTPOST_HEX * 2, OUTPOST_HEX * 2), OUTPOST_LABEL.w, OUTPOST_LABEL.h, angle);
}
