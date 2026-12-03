import * as THREE from "three";
import type { Snapshot, TaskStatus } from "@hq/protocol";
import type { OrbHost } from "../components/Orb3D";
import { expertHue, expertLine } from "./experts";
import { createExpertOrbs } from "./expert-orbs";
import { FINE, GARTH, ORB_BAND, SCALE, driftInto, driftPlan, type DriftPlan, type MemoryKind, type RunMemory, type Space, type SpaceKind, type SpaceLine, type SpacePoint, type V3 } from "./space";

/**
 * The 3D graph's renderer: one WebGL context for everything, G.A.R.T.H.'s orb included (it draws into this renderer
 * through OrbHost, as an object at the origin). Every point is one THREE.Points draw, every line one
 * THREE.LineSegments draw, and the travelling pulses one more Points draw, so hundreds of nodes stay a few draw calls.
 *
 * Colour alone tells the kinds apart; status is brightness or a gentle pulse, never a hue. No text until a cloud is
 * focused, then a few words per point in that cloud. The layout comes from space.ts; this only draws and moves it.
 *
 * It's alive: every point drifts and breathes round its place (within the drift budget the layout's clearances allow
 * for, see driftInto), memory specks swarm round their task, pulses run along lines from running tasks and from
 * G.A.R.T.H. to whatever a turn reads, running tasks shimmer, new points grow out of their parent, finished ones flash
 * and settle, and the scene turns slowly when nobody's touching it. Reduced motion tones all of it right down.
 */

export const KIND_COLOUR: Record<Exclude<SpaceKind, "memory" | "garth" | "expert">, string> = { outpost: "#ffbf5e", task: "#5cc8ff", agent: "#c290ff" };
/** An Expert's own hue (ExpertCard.tsx expertHue), as a colour. */
const expertRgb = (id: string) => new THREE.Color().setHSL(expertHue(id) / 360, 0.8, 0.64, THREE.SRGBColorSpace);
/** A run memory speck's colour, by what it stands for (none shared with a node type). */
export const MEMORY_COLOUR: Record<MemoryKind, string> = {
  read: "#6ff0bd", changed: "#c8f56b", command: "#ff8ad2", web: "#f3eec8", subtask: "#a79bff", result: "#ffffff", error: "#ff5a4e",
};
const LINE_GLOW: Record<SpaceLine["kind"], number> = { link: 0.3, cloud: 0.3, offline: 0.14, lineage: 0.34, retry: 0.3, memory: 0.07, expert: 0.2 }; // memory threads well under task links
/** Status is brightness and size (never colour): live work stands out, finished work recedes. */
const TASK_BRIGHT: Record<TaskStatus, number> = { running: 1.5, needs_input: 1.3, queued: 0.75, reconnecting: 0.65, done: 0.5, failed: 0.36, cancelled: 0.24 };
const TASK_SIZE: Record<TaskStatus, number> = { running: 2.3, needs_input: 2.1, queued: 1.2, reconnecting: 1.1, done: 0.8, failed: 0.72, cancelled: 0.65 };
/** Running: a ring that pings out from the task every this many ms. */
const PING_MS = 1600;
const ACTIVE = new Set<TaskStatus>(["queued", "running", "needs_input", "reconnecting"]);
/** Drawn sizes (glow included), in layout units at WORK scale, shrunk with the layout. */
const SIZE: Record<SpaceKind, number> = { garth: 0, outpost: 20 * SCALE * FINE, task: 13 * SCALE * FINE, agent: 13 * SCALE * FINE, memory: 3.6 * SCALE * FINE, expert: 30 * SCALE * FINE };
/** At most this many Experts get an orb (each is four small draws); any more show as their flare point only. */
const MAX_EXPERT_ORBS = 16;
/** Dust round an Expert's orb: a few dozen motes, against G.A.R.T.H.'s 1,800. */
const MOTES = 40;
/** The orb's outer band, in its own units, and how much bigger it's drawn here: out to the layout's ORB_BAND. */
const ORB_RADIUS = 2.42;
const ORB_SCALE = ORB_BAND / ORB_RADIUS;
const FOV = 50;
const DIM = 0.1;
/** Travelling pulses: how many at once, how fast (world units a second), and G.A.R.T.H.'s colour for its own. */
const PULSES = 160;
const PULSE_SPEED = 16;
const REACH_SPEED = 46;
const REACH_COLOUR: V3 = [0.78, 0.5, 1];
/** Quiet this long and the scene starts turning on its own, this fast (radians a second). */
const IDLE_MS = 6000;
const IDLE_SPIN = 0.045;
const GROW_MS = 1100;

export interface ViewEvents {
  /** A click: on a point, on G.A.R.T.H., or on nothing. */
  pick(p: SpacePoint | null, garth: boolean): void;
  fail(): void;
  /** A tap the page wants for itself (one on the orb's usage gauge, which opens its details): no pick then. */
  claim?(clientX: number, clientY: number, touch: boolean): boolean;
  /** The mouse over a run memory speck (or off them all: null), for its few words. */
  hover?(speck: SpacePoint | null, clientX: number, clientY: number): void;
}

export interface View {
  orbHost: OrbHost;
  setSpace(space: Space): void;
  setStatus(s: Snapshot, selected: string | null): void;
  /** Each task's run memory counts: a speck's size follows how much it stands for. */
  setMemory(memory: RunMemory): void;
  focus(cloud: string | null): void;
  home(): void;
  /** Fly in close to G.A.R.T.H. (its orb or its button clicked). */
  closeIn(): void;
  /** Whether the tap just ended picked a point (so it isn't also a click on a usage arc). */
  tookTap(): boolean;
  /** G.A.R.T.H. reading from something: a pulse runs out to it along the lines from the centre. Returns the hops. */
  reach(targetId: string, onward?: number): number;
  /** A task's run did something: a spike out from G.A.R.T.H. to it, firing on into its run memory. */
  taskEvent(taskId: string): void;
  /** G.A.R.T.H. mid-turn or not: it fires out from the centre while it is. */
  setGarth(busy: boolean): void;
  dispose(): void;
  debug: Record<string, unknown>;
}

const rgb = (hex: string) => new THREE.Color(hex);
const ease = (k: number) => (k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2);
/** Out fast, a touch past, back: something growing into place. */
const grow = (k: number) => (k >= 1 ? 1 : 1 + 2.2 * Math.pow(k - 1, 3) + 1.2 * Math.pow(k - 1, 2));
/** A few words of a title. */
export const fewWords = (t: string, words = 3, most = 24) => {
  const w = t.trim().split(/\s+/).slice(0, words).join(" ");
  return w.length > most ? w.slice(0, most - 1) + "…" : w;
};

export function createView(el: HTMLElement, ev: ViewEvents): View | null {
  let renderer: THREE.WebGLRenderer;
  try {
    renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: "high-performance" });
  } catch {
    return null;
  }
  const px = Math.min(2, window.devicePixelRatio || 1);
  renderer.setPixelRatio(px);
  renderer.setClearColor(0x000000, 0);
  renderer.autoClear = false;
  const canvas = renderer.domElement;
  canvas.style.cssText = "position:absolute;inset:0;width:100%;height:100%;touch-action:none;display:block";
  el.appendChild(canvas);
  const onLost = (e: Event) => (e.preventDefault(), ev.fail());
  canvas.addEventListener("webglcontextlost", onLost);

  const labels = document.createElement("div");
  labels.style.cssText = "position:absolute;inset:0;pointer-events:none;overflow:hidden";
  el.appendChild(labels);

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(FOV, 1, 1, 5000);
  const additive = { transparent: true, depthWrite: false, blending: THREE.AdditiveBlending } as const;
  const U = { uScale: { value: 1 }, uPx: { value: px }, uFogNear: { value: 400 }, uFogFar: { value: 2000 }, uBase: { value: 13 * SCALE * FINE } };
  const pointMat = new THREE.ShaderMaterial({
    uniforms: U,
    ...additive,
    vertexShader: /* glsl */ `
      attribute vec3 aColor; attribute float aSize; attribute float aBright; attribute float aSolid;
      uniform float uScale, uPx, uFogNear, uFogFar, uBase;
      varying vec3 vColor; varying float vBright; varying float vSolid;
      void main(){
        vec4 mv = modelViewMatrix * vec4(position, 1.);
        // the least it's drawn at grows with its size, so a running task stays big however far out you zoom
        float least = mix(2.2, 9. * clamp(aSize / uBase, .7, 2.6), aSolid) * uPx * min(1., aSize * 4.);
        gl_PointSize = clamp(aSize * uScale / -mv.z, least, 90. * uPx);
        float fog = 1. - .7 * smoothstep(uFogNear, uFogFar, -mv.z);
        vColor = aColor; vBright = aBright * fog; vSolid = aSolid;
        gl_Position = projectionMatrix * mv;
      }`,
    fragmentShader: /* glsl */ `
      varying vec3 vColor; varying float vBright; varying float vSolid;
      void main(){
        if (vBright < .002) discard;
        float d = length(gl_PointCoord - .5) * 2.;
        if (d > 1.) discard;
        float core = smoothstep(.4, .3, d);
        float glow = pow(1. - d, 2.2);
        // a task is a solid bead with a halo; a memory point a soft speck
        // a node is a soma, a bead in a soft glow; a memory speck a synapse, a tight bright point in a faint ring
        float synapse = .95 * smoothstep(.34, .12, d) + .35 * smoothstep(.56, .66, d) * smoothstep(.84, .72, d) + .12 * glow;
        float a = mix(synapse, core + .75 * glow, vSolid);
        vec3 c = vColor * a + vec3(1.) * core * vSolid * .22;
        gl_FragColor = vec4(c * vBright, a * vBright);
      }`,
  });
  const lineMat = new THREE.LineBasicMaterial({ vertexColors: true, ...additive, opacity: 0.22 }); // faint: the operator asked for far less line
  scene.fog = new THREE.Fog(0x000000, 400, 2000); // on additive black, fog is fade: depth reads as distance
  // the orb's core as a solid: drawn only into the depth buffer, first, so points, lines and the orb's own far side
  // behind it are hidden as behind any real object (a little inside the plasma, which churns round it)
  const occluder = new THREE.Mesh(new THREE.SphereGeometry(0.5 * ORB_SCALE, 24, 16), new THREE.MeshBasicMaterial({ colorWrite: false }));
  occluder.renderOrder = -1;
  scene.add(occluder);
  let pointsObj: THREE.Points | null = null;
  let linesObj: THREE.LineSegments | null = null;
  // the Experts' small orbs (expert-orbs.ts): drawn over their points, which show only as a flare when a spike lands
  const xorbs = createExpertOrbs(scene, U.uScale, MOTES);
  /** Per point: an Expert in use by a live task, and its glow from its note count (0 to 1). */
  let expertBusy = new Uint8Array(0), expertNotes = new Float32Array(0);
  /** What an Expert's focus line says (expertLine): its counts and live tasks, from the latest snapshot. */
  const expertText = new Map<string, string>();
  /** Lit with the focused cloud beside its own members: an Expert's tasks, or the Experts a topic's tasks use. */
  let litWith = new Set<number>();

  // ── state ──
  let space: Space | null = null;
  let plan: DriftPlan | null = null;
  let n = 0;
  /** cur: where each point's place is now (easing to `to` after a new layout); live: that plus its drift, as drawn. */
  let cur = new Float32Array(0), from = new Float32Array(0), to = new Float32Array(0), live = new Float32Array(0);
  let colour = new Float32Array(0), baseBright = new Float32Array(0), pulse = new Float32Array(0), dimNow = new Float32Array(0);
  let born = new Float64Array(0), flash = new Float32Array(0), sizeBase = new Float32Array(0), phase = new Float32Array(0);
  let tweenAt = -1e9;
  const TWEEN_MS = 900;
  let shownLines: SpaceLine[] = [];
  let lineIdx = new Int32Array(0);
  let lineBase = new Float32Array(0);
  /** Each shown fibre's bend (space.ts SpaceLine.bend, 0 when straight), and a spike on it now: [brightness, where 0..1 from its a end]. */
  let lineBend = new Float32Array(0);
  let excite = new Float32Array(0);
  /** Drawn as this many short segments, so a fibre can bow and taper. */
  const FIBRE_STEPS = 8;
  /** For each point, the shown lines that touch it. */
  let adj: number[][] = [];
  let focusCloud: string | null = null;
  let selectedId: string | null = null;
  const titles = new Map<string, string>();
  const lastStatus = new Map<string, TaskStatus>();
  /** Browser checks only (debug.pretend): a status to show a task as, instead of its own. */
  const pretend = new Map<string, TaskStatus>();
  let lastSnap: Snapshot | null = null;
  let runMemory: RunMemory = {};
  /** How much a speck stands for: 1 thing a small speck, dozens about three times as big. */
  const speckScale = (owner: string | undefined, kind: MemoryKind | undefined) => {
    const count = (owner && runMemory[owner]?.find((m) => m.kind === kind)?.count) || 1;
    return Math.min(3.2, 0.9 + 0.55 * Math.log2(1 + count));
  };

  // ── camera: orbit round a target ──
  const orbit = { target: new THREE.Vector3(), theta: 0.6, phi: 1.15, dist: 600 };
  let fly: { t0: number; ms: number; a: typeof orbit; b: typeof orbit } | null = null;
  let lastTouch = performance.now();
  const copyOrbit = (o: typeof orbit) => ({ target: o.target.clone(), theta: o.theta, phi: o.phi, dist: o.dist });
  const flyTo = (b: Partial<typeof orbit>, ms = 850) => {
    const a = copyOrbit(orbit);
    const goal = { target: b.target ?? a.target.clone(), theta: b.theta ?? a.theta, phi: b.phi ?? a.phi, dist: b.dist ?? a.dist };
    // the short way round
    while (goal.theta - a.theta > Math.PI) goal.theta -= 2 * Math.PI;
    while (goal.theta - a.theta < -Math.PI) goal.theta += 2 * Math.PI;
    fly = { t0: performance.now(), ms, a, b: goal };
    lastTouch = performance.now();
  };
  const fovMin = () => {
    const v = (FOV * Math.PI) / 180;
    return Math.min(v, 2 * Math.atan(Math.tan(v / 2) * camera.aspect));
  };
  /** Close enough that the graph fills the screen round the orb: most of it just fits the narrower side (outliers run off). */
  const homeDist = () => {
    const radii: number[] = [];
    for (let i = 0; i < n; i++) radii.push(Math.hypot(to[i * 3], to[i * 3 + 1], to[i * 3 + 2]));
    radii.sort((a, b) => a - b);
    const r = Math.max(ORB_BAND * 1.3, radii[Math.floor(radii.length * 0.85)] ?? 0);
    return Math.min(3000, r / Math.tan(fovMin() / 2) + r * 0.3);
  };

  // ── pulses: sprites that run along lines ──
  const pLine = new Int32Array(PULSES).fill(-1), pT0 = new Float64Array(PULSES), pDur = new Float32Array(PULSES), pStrength = new Float32Array(PULSES);
  const pChain: Array<number[] | null> = new Array(PULSES).fill(null);
  const pFrom = new Int32Array(PULSES); // which end it sets off from: 0 = the line's a, 1 = its b
  const pPos = new Float32Array(PULSES * 3), pCol = new Float32Array(PULSES * 3), pSize = new Float32Array(PULSES).fill(12 * SCALE * FINE), pBright = new Float32Array(PULSES);
  const pulseGeo = new THREE.BufferGeometry();
  pulseGeo.setAttribute("position", new THREE.BufferAttribute(pPos, 3).setUsage(THREE.DynamicDrawUsage));
  pulseGeo.setAttribute("aColor", new THREE.BufferAttribute(pCol, 3).setUsage(THREE.DynamicDrawUsage));
  pulseGeo.setAttribute("aSize", new THREE.BufferAttribute(pSize, 1).setUsage(THREE.DynamicDrawUsage));
  pulseGeo.setAttribute("aBright", new THREE.BufferAttribute(pBright, 1).setUsage(THREE.DynamicDrawUsage));
  pulseGeo.setAttribute("aSolid", new THREE.BufferAttribute(new Float32Array(PULSES).fill(1), 1));
  const pulsesObj = new THREE.Points(pulseGeo, pointMat);
  pulsesObj.frustumCulled = false;
  scene.add(pulsesObj);

  // ── halos: a ring round each live task, in its own colour: pinging out while it runs, steady and blinking while it waits ──
  const HALOS = 64;
  const hPos = new Float32Array(HALOS * 3), hCol = new Float32Array(HALOS * 3), hSize = new Float32Array(HALOS), hBright = new Float32Array(HALOS);
  const haloGeo = new THREE.BufferGeometry();
  haloGeo.setAttribute("position", new THREE.BufferAttribute(hPos, 3).setUsage(THREE.DynamicDrawUsage));
  haloGeo.setAttribute("aColor", new THREE.BufferAttribute(hCol, 3).setUsage(THREE.DynamicDrawUsage));
  haloGeo.setAttribute("aSize", new THREE.BufferAttribute(hSize, 1).setUsage(THREE.DynamicDrawUsage));
  haloGeo.setAttribute("aBright", new THREE.BufferAttribute(hBright, 1).setUsage(THREE.DynamicDrawUsage));
  const haloMat = new THREE.ShaderMaterial({
    uniforms: U,
    ...additive,
    vertexShader: /* glsl */ `
      attribute vec3 aColor; attribute float aSize; attribute float aBright;
      uniform float uScale, uPx;
      varying vec3 vColor; varying float vBright;
      void main(){
        vec4 mv = modelViewMatrix * vec4(position, 1.);
        // never so small it can't be seen: a live task is findable at any zoom
        gl_PointSize = clamp(aSize * uScale / -mv.z, 22. * uPx * clamp(aSize / 3., .6, 2.2), 160. * uPx);
        vColor = aColor; vBright = aBright;
        gl_Position = projectionMatrix * mv;
      }`,
    fragmentShader: /* glsl */ `
      varying vec3 vColor; varying float vBright;
      void main(){
        if (vBright < .002) discard;
        float d = length(gl_PointCoord - .5) * 2.;
        float ring = smoothstep(.6, .8, d) * smoothstep(1., .86, d) + .12 * smoothstep(1., .2, d);
        gl_FragColor = vec4(vColor * ring * vBright, ring * vBright);
      }`,
  });
  const halosObj = new THREE.Points(haloGeo, haloMat);
  halosObj.frustumCulled = false;
  scene.add(halosObj);
  /** A point on shown fibre k, `t` from its a end: its drifting ends, bowed by its bend. */
  const onFibre = (k: number, t: number, out: Float32Array | number[], o = 0) => {
    const a = lineIdx[k * 2] * 3, b = lineIdx[k * 2 + 1] * 3, w = 2 * t * (1 - t);
    for (let j = 0; j < 3; j++) out[o + j] = live[a + j] + (live[b + j] - live[a + j]) * t + lineBend[k * 3 + j] * w;
  };
  const lineLen = (k: number) => {
    const a = lineIdx[k * 2], b = lineIdx[k * 2 + 1];
    return Math.hypot(live[a * 3] - live[b * 3], live[a * 3 + 1] - live[b * 3 + 1], live[a * 3 + 2] - live[b * 3 + 2]);
  };
  const pHops = new Int8Array(PULSES);
  /**
   * Fire a spike down shown fibre k (from its `a` end unless `fromB`). `chain`: more hops to run after it, as
   * [fibre, fromB, ...] (G.A.R.T.H. reaching for something). `hops`: how many times the node it reaches may fire on in
   * turn, outward, like a neuron passing a signal on.
   */
  const spawn = (k: number, fromB: boolean, c: ArrayLike<number>, strength: number, speed: number, chain: number[] | null = null, now = performance.now(), hops = 0) => {
    let slot = -1;
    for (let s = 0; s < PULSES; s++) if (pLine[s] < 0) (slot = s), (s = PULSES);
    if (slot < 0) return;
    pLine[slot] = k;
    pFrom[slot] = fromB ? 1 : 0;
    pT0[slot] = now;
    pDur[slot] = Math.max(300, Math.min(2200, (lineLen(k) / speed) * 1000));
    pStrength[slot] = strength;
    pCol.set([c[0], c[1], c[2]], slot * 3);
    pChain[slot] = chain;
    pHops[slot] = hops;
  };
  /** The fibres leading on from node i, outward (away from G.A.R.T.H., or into its run memory), not back the way a spike came. */
  const outward = (i: number, came: number) => {
    const r = Math.hypot(live[i * 3], live[i * 3 + 1], live[i * 3 + 2]);
    return (adj[i] ?? []).filter((k) => {
      if (k === came) return false;
      const j = lineIdx[k * 2] === i ? lineIdx[k * 2 + 1] : lineIdx[k * 2];
      return shownLines[k].kind === "memory" || Math.hypot(live[j * 3], live[j * 3 + 1], live[j * 3 + 2]) > r;
    });
  };
  /** Node i fires: a spike down one or two of its outward fibres, which may fire on in turn. */
  const fireFrom = (i: number, hops: number, strength: number, now: number, came = -1, c?: ArrayLike<number>) => {
    const next = outward(i, came);
    if (!next.length) return;
    const branches = Math.min(next.length, Math.random() < 0.35 ? 2 : 1);
    for (let b = 0; b < branches; b++) {
      const k = next.splice(Math.floor(Math.random() * next.length), 1)[0];
      const colourOf = c ?? (space?.points[i].kind === "garth" ? REACH_COLOUR : colour.subarray(i * 3, i * 3 + 3));
      spawn(k, lineIdx[k * 2] !== i, colourOf, strength, PULSE_SPEED * 1.8, null, now, hops);
    }
  };
  const runPulses = (now: number) => {
    let active = 0;
    excite.fill(0);
    for (let s = 0; s < PULSES; s++) {
      const k = pLine[s];
      if (k < 0 || k * 2 + 1 >= lineIdx.length) {
        pLine[s] = -1;
        pBright[s] = 0;
        continue;
      }
      const u = (now - pT0[s]) / pDur[s];
      if (u >= 1) {
        const chain = pChain[s];
        const end = lineIdx[k * 2 + (pFrom[s] ? 0 : 1)];
        pLine[s] = -1;
        pBright[s] = 0;
        // the node it reaches fires: a brief flare, and sometimes the spike passed on, outward
        flash[end] = Math.max(flash[end], chain ? 0.8 : 0.55 * Math.min(1.4, pStrength[s]));
        if (chain && chain.length >= 2) spawn(chain[0], chain[1] === 1, pCol.subarray(s * 3, s * 3 + 3), pStrength[s], REACH_SPEED, chain.slice(2), now, pHops[s]);
        else if (pHops[s] > 0 && Math.random() < 0.8) {
          fireFrom(end, pHops[s] - 1, pStrength[s] * 0.85, now, k);
          debug.cascades = ((debug.cascades as number) ?? 0) + 1;
        }
        continue;
      }
      active++;
      const e = ease(u);
      const t = pFrom[s] ? 1 - e : e;
      onFibre(k, t, pPos, s * 3);
      const a = lineIdx[k * 2], b = lineIdx[k * 2 + 1];
      const lit = pStrength[s] * Math.sin(Math.PI * Math.min(1, u * 1.3)) * Math.min(dimNow[a], dimNow[b]) ** 0.5;
      pBright[s] = lit;
      // the fibre lights up where the spike is
      if (lit > excite[k * 2]) (excite[k * 2] = lit), (excite[k * 2 + 1] = t);
    }
    for (const name of ["position", "aColor", "aBright"]) pulseGeo.getAttribute(name).needsUpdate = true;
    debug.pulses = active;
  };
  const reach = (targetId: string, onward = 1) => {
    if (!space) return 0;
    const target = space.index.get(targetId), start = space.index.get(GARTH);
    if (target === undefined || start === undefined) return 0;
    // the shortest way out from G.A.R.T.H. along drawn lines
    const via = new Int32Array(n).fill(-2);
    via[start] = -1;
    const queue = [start];
    for (let q = 0; q < queue.length && via[target] === -2; q++) {
      const i = queue[q];
      for (const k of adj[i] ?? []) {
        const j = lineIdx[k * 2] === i ? lineIdx[k * 2 + 1] : lineIdx[k * 2];
        if (via[j] !== -2 || shownLines[k].kind === "memory" || (shownLines[k].kind === "expert" && j !== target)) continue;
        via[j] = k;
        queue.push(j);
      }
    }
    if (via[target] === -2 || target === start) return 0;
    const hops: number[] = [];
    for (let i = target; via[i] >= 0; ) {
      const k = via[i];
      const fromB = lineIdx[k * 2] === i; // walking back: this hop ran towards i
      hops.unshift(k, fromB ? 1 : 0);
      i = fromB ? lineIdx[k * 2 + 1] : lineIdx[k * 2];
    }
    // reaching it, the target fires on `onward` more times, into its run memory and beyond
    spawn(hops[0], hops[1] === 1, REACH_COLOUR, 1.6, REACH_SPEED, hops.slice(2), performance.now(), onward);
    debug.reaches = ((debug.reaches as number) ?? 0) + 1;
    return hops.length / 2;
  };
  /** A task's run did something (a new event): a spike from G.A.R.T.H. out to it, firing on into its specks. */
  const taskEventAt = new Map<string, number>();
  const taskEvent = (taskId: string) => {
    const now = performance.now();
    if (reducedMotion.matches || now - (taskEventAt.get(taskId) ?? -1e9) < 600) return;
    taskEventAt.set(taskId, now);
    if (reach(taskId, 1)) debug.taskFires = ((debug.taskFires as number) ?? 0) + 1;
  };
  const setGarth = (busy: boolean) => {
    // a turn starting: a burst from the centre, then firing for as long as it goes on
    if (busy && !garthBusy && !reducedMotion.matches && space) {
      const hub = space.index.get(GARTH);
      if (hub !== undefined) for (let b = 0; b < 3; b++) fireFrom(hub, 3, 1.5, performance.now());
    }
    garthBusy = busy;
  };

  // ── space and status ──
  const setSpace = (next: Space) => {
    const now = performance.now();
    const prev = new Map<string, V3>();
    const prevIdx = new Map<string, number>();
    if (space) space.points.forEach((p, i) => (prev.set(p.id, [cur[i * 3], cur[i * 3 + 1], cur[i * 3 + 2]]), prevIdx.set(p.id, i)));
    const first = !space;
    const keep = (arr: ArrayLike<number>, id: string, fallback: number) => {
      const i = prevIdx.get(id);
      return i === undefined ? fallback : arr[i];
    };
    const old = { dim: dimNow, born, flash };
    space = next;
    plan = driftPlan(next);
    n = next.points.length;
    cur = new Float32Array(n * 3);
    from = new Float32Array(n * 3);
    to = new Float32Array(n * 3);
    live = new Float32Array(n * 3);
    colour = new Float32Array(n * 3);
    baseBright = new Float32Array(n).fill(0.8);
    pulse = new Float32Array(n);
    dimNow = new Float32Array(n);
    born = new Float64Array(n);
    flash = new Float32Array(n);
    phase = new Float32Array(n);
    sizeBase = new Float32Array(next.points.map((p) => SIZE[p.kind]));
    expertBusy = new Uint8Array(n);
    expertNotes = new Float32Array(n);
    const parentOf = new Map<string, string>();
    for (const l of next.lines) if (l.kind === "lineage" || l.kind === "retry" || l.kind === "memory") parentOf.set(l.b, l.a);
    next.points.forEach((p, i) => {
      to.set(p.at, i * 3);
      // something new grows out of what made it (or out of G.A.R.T.H.), instead of popping in
      const was = prev.get(p.id) ?? prev.get(parentOf.get(p.id) ?? "") ?? (first ? p.at : ([p.at[0] * 0.5, p.at[1] * 0.5, p.at[2] * 0.5] as V3));
      from.set(was, i * 3);
      cur.set(was, i * 3);
      live.set(was, i * 3);
      const c =
        p.kind === "memory" ? rgb(MEMORY_COLOUR[p.memory ?? "read"])
        : p.kind === "garth" ? new THREE.Color(0, 0, 0)
        : p.kind === "expert" ? expertRgb(p.expert ?? p.id)
        : rgb(KIND_COLOUR[p.kind]);
      colour.set([c.r, c.g, c.b], i * 3);
      dimNow[i] = keep(old.dim, p.id, first ? 1 : 0);
      // on opening, everything grows out at once, memory a beat after its task; later, only what's new grows
      born[i] = keep(old.born, p.id, first ? now + (p.kind === "memory" ? 250 : 0) + (i % 17) * 18 : now);
      flash[i] = keep(old.flash, p.id, 0);
      phase[i] = plan!.phase[i * 3];
    });
    tweenAt = first ? -1e9 : now;
    if (pointsObj) {
      scene.remove(pointsObj);
      pointsObj.geometry.dispose();
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.BufferAttribute(live, 3).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute("aColor", new THREE.BufferAttribute(colour, 3));
    g.setAttribute("aSize", new THREE.BufferAttribute(new Float32Array(n), 1).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute("aBright", new THREE.BufferAttribute(new Float32Array(n), 1).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute("aSolid", new THREE.BufferAttribute(new Float32Array(next.points.map((p) => (p.kind === "memory" ? 0 : 1))), 1));
    pointsObj = new THREE.Points(g, pointMat);
    pointsObj.frustumCulled = false;
    scene.add(pointsObj);
    pLine.fill(-1); // the lines they ran on are renumbered
    xorbs.set(
      next.points.flatMap((p, i) => (p.kind === "expert" ? [{ i, id: p.expert ?? p.id, colour: new THREE.Color(colour[i * 3], colour[i * 3 + 1], colour[i * 3 + 2]) }] : [])).slice(0, MAX_EXPERT_ORBS),
    );
    debug.expertOrbs = xorbs.count();
    rebuildLines();
    if (first) {
      orbit.dist = homeDist();
      debug.homeDist = orbit.dist;
    }
    if (focusCloud && !next.clouds.some((c) => c.id === focusCloud)) focus(null);
    else if (focusCloud) relit(), relabel();
  };

  /** The visible lines, plus a hidden one while its task is selected (as on the flat graph). */
  const rebuildLines = () => {
    if (!space) return;
    shownLines = space.lines.filter((l) => !l.hidden || l.a === selectedId || l.b === selectedId);
    const m = shownLines.length;
    lineIdx = new Int32Array(m * 2);
    lineBase = new Float32Array(m * 6);
    lineBend = new Float32Array(m * 3);
    excite = new Float32Array(m * 2);
    adj = Array.from({ length: n }, () => []);
    shownLines.forEach((l, k) => {
      const a = space!.index.get(l.a)!, b = space!.index.get(l.b)!;
      lineIdx[k * 2] = a;
      lineIdx[k * 2 + 1] = b;
      if (l.bend) lineBend.set(l.bend, k * 3);
      adj[a].push(k);
      adj[b].push(k);
      const glow = LINE_GLOW[l.kind];
      // a line takes its colours from its ends, so a memory thread is the memory's colour, a lineage the task's
      const ca = l.a === GARTH ? [0.31, 0.82, 1] : [colour[a * 3], colour[a * 3 + 1], colour[a * 3 + 2]];
      const cb = [colour[b * 3], colour[b * 3 + 1], colour[b * 3 + 2]];
      const warm = l.kind === "retry" ? [1, 0.7, 0.35] : l.kind === "offline" ? [1, 0.36, 0.48] : null;
      lineBase.set((warm ?? ca).map((v) => v * glow), k * 6);
      lineBase.set((warm ?? cb).map((v) => v * glow), k * 6 + 3);
    });
    pLine.fill(-1);
    if (linesObj) {
      scene.remove(linesObj);
      linesObj.geometry.dispose();
    }
    const g = new THREE.BufferGeometry();
    // each fibre: FIBRE_STEPS short segments (two vertices each), so it can bow and taper
    g.setAttribute("position", new THREE.BufferAttribute(new Float32Array(m * FIBRE_STEPS * 6), 3).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute("color", new THREE.BufferAttribute(new Float32Array(m * FIBRE_STEPS * 6), 3).setUsage(THREE.DynamicDrawUsage));
    linesObj = new THREE.LineSegments(g, lineMat);
    linesObj.frustumCulled = false;
    scene.add(linesObj);
    linesDirty = true;
    debug.lines = m;
    debug.hidden = space.lines.length - m;
    debug.bowed = shownLines.filter((l) => l.bend).length;
  };
  let linesDirty = true;
  let wasFiring = false; // a spike just finished: its fibre's light still needs putting back

  const setStatus = (s: Snapshot, selected: string | null) => {
    titles.clear();
    for (const t of s.tasks) titles.set(t.id, t.title);
    for (const o of s.outposts) titles.set(o.id, o.name.replace(".local", ""));
    for (const a of s.agents ?? []) titles.set(a.id, a.title ?? `${a.harness} session`);
    const liveOf = new Map<string, number>();
    for (const t of s.tasks) if (t.expert && ACTIVE.has(pretend.get(t.id) ?? t.status)) liveOf.set(t.expert, (liveOf.get(t.expert) ?? 0) + 1);
    const expertsById = new Map((s.experts ?? []).map((e) => [e.id, e]));
    expertText.clear();
    for (const e of s.experts ?? []) {
      titles.set(`expert:${e.id}`, e.name);
      expertText.set(e.id, expertLine(e, liveOf.get(e.id) ?? 0));
    }
    const reveal = selected !== selectedId;
    selectedId = selected;
    if (!space) return;
    const task = new Map(s.tasks.map((t) => [t.id, t]));
    const out = new Map(s.outposts.map((o) => [o.id, o]));
    const agents = new Map((s.agents ?? []).map((a) => [a.id, a]));
    space.points.forEach((p, i) => {
      let b = 0.85, pl = 0, sz = 1;
      if (p.kind === "task" || p.kind === "memory") {
        const t = task.get(p.owner ?? p.id);
        const st = t ? (pretend.get(t.id) ?? t.status) : undefined;
        b = st ? TASK_BRIGHT[st] : 0.6;
        if (st === "running") pl = 1;
        if (st === "needs_input") pl = 2;
        if (p.kind === "task" && st) sz = TASK_SIZE[st];
        // a live task's memory is lit a little too; a finished one's recedes with it
        if (p.kind === "memory") (b = Math.min(1, b) * 0.75), (pl = 0), (sz = speckScale(p.owner, p.memory));
        // a task that's just finished flashes once and settles; one just starting gets a smaller lift
        if (st && p.kind === "task") {
          const was = lastStatus.get(p.id);
          if (was && was !== st) {
            flash[i] = ACTIVE.has(was) && !ACTIVE.has(st) ? 1 : 0.6;
            if (!reducedMotion.matches) fireFrom(i, 1, 1.4, performance.now()); // starting or finishing, it fires into its run
          }
          lastStatus.set(p.id, st);
        }
      } else if (p.kind === "expert") {
        // its orb is drawn by expert-orbs.ts; the point itself only flares when a spike reaches it
        const e = expertsById.get(p.expert ?? "");
        b = 0;
        expertBusy[i] = (liveOf.get(p.expert ?? "") ?? 0) > 0 ? 1 : 0;
        expertNotes[i] = Math.min(1, Math.log2(1 + (e?.notes ?? 0)) / 8);
      } else if (p.kind === "outpost") b = out.get(p.id)?.status === "online" ? 1 : 0.35;
      else if (p.kind === "agent") {
        const a = agents.get(p.id);
        const live = a?.status === "running" || a?.status === "starting";
        b = live ? TASK_BRIGHT.running : a?.status === "waiting" ? TASK_BRIGHT.needs_input : 0.55;
        pl = live ? 1 : a?.status === "waiting" ? 2 : 0;
        sz = live ? TASK_SIZE.running : a?.status === "waiting" ? TASK_SIZE.needs_input : 0.85;
      }
      baseBright[i] = b;
      pulse[i] = pl;
      sizeBase[i] = SIZE[p.kind] * sz * (p.id === selected ? 1.5 : 1);
    });
    lastSnap = s;
    if (reveal) rebuildLines();
    if (focusCloud) relabel();
  };

  // ── focus and labels ──
  type Label = { el: HTMLDivElement; i: number; lift: number; w?: number; h?: number };
  let shown: Label[] = [];
  const relabel = () => {
    labels.replaceChildren();
    shown = [];
    if (!space || !focusCloud) return;
    const cloud = space.clouds.find((c) => c.id === focusCloud);
    if (!cloud) return;
    const make = (text: string, i: number, lift: number, head = false, sub = false) => {
      const d = document.createElement("div");
      d.textContent = text;
      d.style.cssText = `position:absolute;left:0;top:0;white-space:nowrap;font:${head ? "600 11px" : "10px"} var(--mono, monospace);letter-spacing:${head ? "0.2em" : "0.06em"};${head ? "text-transform:uppercase;" : ""}color:${head ? "var(--cyan, #4fd1ff)" : "rgba(222,236,255,0.86)"};text-shadow:0 0 6px #000,0 0 2px #000;opacity:0;transition:opacity .35s`;
      if (sub) d.style.color = "rgba(222,236,255,0.7)";
      d.className = head ? "g3-label g3-head" : sub ? "g3-label g3-sub" : "g3-label";
      labels.appendChild(d);
      requestAnimationFrame(() => (d.style.opacity = "1"));
      shown.push({ el: d, i, lift });
    };
    const first = space.points[space.index.get(cloud.members[0])!];
    if (first?.kind === "expert") {
      // an Expert: its name over it, its counts and live tasks under it, and a few words for each of its tasks
      const xi = space.index.get(first.id)!;
      make(cloud.name, xi, -1, true);
      make(expertText.get(first.expert ?? "") ?? "", xi, 2, false, true);
      for (const k of [...litWith].slice(0, 40)) if (space.points[k].kind === "task") make(fewWords(titles.get(space.points[k].id) ?? space.points[k].id), k, 12);
      debug.labels = shown.length;
      return;
    }
    const members = cloud.members.map((id) => space!.index.get(id)!).filter((i) => space!.points[i].kind !== "memory");
    for (const i of members.slice(0, 60)) make(fewWords(titles.get(space.points[i].id) ?? space.points[i].id), i, 12);
    // the cloud's name, over its most central point
    const centreIdx = members.reduce((best, i) => {
      const d = (k: number) => Math.hypot(to[k * 3] - cloud.centre[0], to[k * 3 + 1] - cloud.centre[1], to[k * 3 + 2] - cloud.centre[2]);
      return best < 0 || d(i) < d(best) ? i : best;
    }, -1);
    if (centreIdx >= 0) make(cloud.name, centreIdx, -1, true);
    debug.labels = shown.length;
  };
  /** What lights up with a cloud besides its own: an Expert's tasks, or the Experts its tasks were dispatched with. */
  const relit = () => {
    litWith = new Set();
    if (!space || !focusCloud) return;
    const inCloud = (id: string) => space!.points[space!.index.get(id)!]?.cloud === focusCloud;
    for (const l of space.lines) {
      if (l.kind !== "expert" || l.a === GARTH) continue;
      if (inCloud(l.a)) litWith.add(space.index.get(l.b)!);
      else if (inCloud(l.b)) litWith.add(space.index.get(l.a)!);
    }
  };
  const focus = (cloud: string | null) => {
    focusCloud = cloud;
    debug.focus = cloud;
    relit();
    relabel();
    const c = cloud && space?.clouds.find((x) => x.id === cloud);
    if (!c) return void flyTo({ target: new THREE.Vector3(), dist: homeDist() });
    const centre = new THREE.Vector3(...c.centre);
    const out = centre.lengthSq() > 1 ? centre.clone().normalize() : new THREE.Vector3(0, 0, 1);
    // seen from outside and a little to one side, so G.A.R.T.H. sits off beside the cloud rather than right behind it
    const side = new THREE.Vector3().crossVectors(out, Math.abs(out.y) < 0.9 ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(1, 0, 0)).normalize();
    const dir = out.multiplyScalar(Math.cos(0.65)).addScaledVector(side, Math.sin(0.65)).normalize();
    flyTo({ target: centre, theta: Math.atan2(dir.x, dir.z), phi: Math.acos(Math.max(-1, Math.min(1, dir.y))), dist: Math.max(ORB_BAND * 2.2, (c.radius * 1.3) / Math.sin(fovMin() / 2)) });
  };
  const home = () => {
    focusCloud = null;
    litWith = new Set();
    debug.focus = null;
    relabel();
    flyTo({ target: new THREE.Vector3(), dist: homeDist(), theta: 0.6, phi: 1.15 });
  };
  /** In close on G.A.R.T.H.: the orb's rings across about three-quarters of the narrower side, its outposts round it (the operator's distance). */
  const closeIn = () => {
    focusCloud = null;
    litWith = new Set();
    debug.focus = null;
    relabel();
    const dist = ORB_BAND / (0.72 * Math.tan(fovMin() / 2)); // the operator: a little further out than the orb filling the screen
    debug.closeDist = dist;
    flyTo({ target: new THREE.Vector3(), dist }, 900);
  };

  // ── input: drag to orbit, right- or shift-drag (or two fingers together) to pan, wheel or pinch to zoom, tap to pick ──
  const pointers = new Map<number, { x: number; y: number }>();
  let press: { x: number; y: number; t: number; moved: boolean; multi: boolean; pan: boolean } | null = null;
  const pair = () => {
    const [a, b] = [...pointers.values()];
    return { span: Math.hypot(a.x - b.x, a.y - b.y), x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  };
  const zoom = (k: number) => {
    fly = null;
    lastTouch = performance.now();
    orbit.dist = Math.max(6, Math.min(1500, orbit.dist * k));
  };
  const right = new THREE.Vector3(), upward = new THREE.Vector3();
  /** Slide the view with the pointer: the orbit's centre moves in the screen's plane, as far as the screen moved at that depth. */
  const pan = (dx: number, dy: number) => {
    fly = null;
    lastTouch = performance.now();
    const perPx = (2 * orbit.dist * Math.tan(((FOV * Math.PI) / 180) / 2)) / H;
    right.setFromMatrixColumn(camera.matrix, 0);
    upward.setFromMatrixColumn(camera.matrix, 1);
    orbit.target.addScaledVector(right, -dx * perPx).addScaledVector(upward, dy * perPx);
    debug.pans = ((debug.pans as number) ?? 0) + 1;
  };
  const onDown = (e: PointerEvent) => {
    canvas.setPointerCapture?.(e.pointerId);
    lastTouch = performance.now(); // a touch stops the idle turn at once
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.size === 1) press = { x: e.clientX, y: e.clientY, t: performance.now(), moved: false, multi: false, pan: e.button === 2 || e.shiftKey };
    else if (press) press.multi = true;
  };
  const onMove = (e: PointerEvent) => {
    const p = pointers.get(e.pointerId);
    if (!p) {
      if (e.pointerType === "mouse") hoverAt(e.clientX, e.clientY); // no button down: just looking
      return;
    }
    lastTouch = performance.now();
    const dx = e.clientX - p.x, dy = e.clientY - p.y;
    if (pointers.size >= 2) {
      // two fingers: moving together pans, spreading or closing zooms, and a mix does both
      const before = pair();
      p.x = e.clientX;
      p.y = e.clientY;
      const after = pair();
      if (before.span > 0 && after.span > 0) zoom(before.span / after.span);
      pan(after.x - before.x, after.y - before.y);
      return;
    }
    p.x = e.clientX;
    p.y = e.clientY;
    if (press && Math.hypot(e.clientX - press.x, e.clientY - press.y) > 5) press.moved = true;
    if (!press?.moved) return;
    if (press.pan) return pan(dx, dy);
    fly = null;
    orbit.theta -= dx * 0.006;
    orbit.phi = Math.max(0.08, Math.min(Math.PI - 0.08, orbit.phi - dy * 0.006));
    debug.orbits = (debug.orbits as number) + 1;
  };
  const onMenu = (e: Event) => e.preventDefault(); // right-drag pans: no menu at the end of it
  canvas.addEventListener("contextmenu", onMenu);
  const onUp = (e: PointerEvent) => {
    const had = pointers.delete(e.pointerId);
    lastTouch = performance.now();
    if (!had || pointers.size || !press) return;
    const p = press;
    press = null;
    if (!p.moved && !p.multi && performance.now() - p.t < 700) {
      const touch = e.pointerType !== "mouse";
      pick(e.clientX, e.clientY, touch);
    }
  };
  const onWheel = (e: WheelEvent) => {
    e.preventDefault();
    zoom(Math.exp(e.deltaY * (e.deltaMode === 1 ? 0.05 : 0.0015)));
  };
  canvas.addEventListener("pointerdown", onDown);
  canvas.addEventListener("pointermove", onMove);
  canvas.addEventListener("pointerup", onUp);
  canvas.addEventListener("pointercancel", onUp);
  canvas.addEventListener("wheel", onWheel, { passive: false });

  const v = new THREE.Vector3();
  const toScreen = (i: number): { x: number; y: number; z: number } | null => {
    v.set(live[i * 3], live[i * 3 + 1], live[i * 3 + 2]).project(camera);
    if (v.z < -1 || v.z > 1) return null;
    return { x: ((v.x + 1) / 2) * W, y: ((1 - v.y) / 2) * H, z: v.z };
  };
  const pick = (clientX: number, clientY: number, touch: boolean) => {
    if (!space) return;
    // the orb's usage gauge takes every tap on its area first, over anything drawn near it (the operator's wish:
    // its fine arcs were hard to hit among the points)
    if (ev.claim?.(clientX, clientY, touch)) return;
    const r = canvas.getBoundingClientRect();
    const x = clientX - r.left, y = clientY - r.top;
    let best = -1, bestScore = Infinity;
    const reachPx = touch ? 26 : 16;
    // the orb's core hides what's behind it, for clicks as for the eye: a point there can't be picked
    const coreWorld = 0.5 * ORB_SCALE, coreDepth = camera.position.length();
    const corePx = orbAt ? (orbAt.s / 2) * (0.5 / ORB_RADIUS) : 0; // orbAt.s spans the outer band
    for (let i = 0; i < n; i++) {
      const p = space.points[i];
      if (p.kind === "garth") continue;
      const s = toScreen(i);
      if (!s) continue;
      // an Expert's orb is bigger than a point: the whole of it takes the tap
      const d = Math.hypot(s.x - x, s.y - y) - (p.kind === "expert" ? 12 : 0);
      if (d > reachPx) continue;
      if (orbAt && Math.hypot(s.x - orbAt.x, s.y - orbAt.y) < corePx) {
        const depth = Math.hypot(live[i * 3] - camera.position.x, live[i * 3 + 1] - camera.position.y, live[i * 3 + 2] - camera.position.z);
        if (depth > coreDepth - coreWorld) continue;
        // on the core G.A.R.T.H. wins, unless a task or outpost is right under the pointer (memory specks speckle it)
        if (p.kind === "memory" || d > 10) continue;
      }
      // a solid point wins over a memory speck at the same spot, and a lit one over a dimmed one
      const score = d - (p.kind === "memory" ? 0 : 7) - (dimNow[i] > 0.5 ? 4 : 0);
      if (score < bestScore) (bestScore = score), (best = i);
    }
    // (the usage gauge already had its chance above) a task, outpost or session in reach takes the tap; failing that
    // the speck, the orb or empty space
    const solid = best >= 0 && space.points[best].kind !== "memory";
    if (solid) return (pickedAt = performance.now()), ev.pick(space.points[best], false);
    if (best >= 0) return (pickedAt = performance.now()), ev.pick(space.points[best], false);
    const onOrb = orbAt && Math.hypot(x - orbAt.x, y - orbAt.y) < orbAt.s * 0.2;
    ev.pick(null, !!onOrb);
  };
  let pickedAt = -1e9;
  /** The mouse over a speck: its few words (no text otherwise, as everywhere in this view). */
  let hoverAtMs = 0, hovered = -1;
  const hoverAt = (clientX: number, clientY: number) => {
    const now = performance.now();
    if (now - hoverAtMs < 40 || !space) return;
    hoverAtMs = now;
    const r = canvas.getBoundingClientRect();
    const x = clientX - r.left, y = clientY - r.top;
    const corePx = orbAt ? (orbAt.s / 2) * (0.5 / ORB_RADIUS) : 0;
    let best = -1, bestD = 12;
    for (let i = 0; i < n; i++) {
      if (space.points[i].kind !== "memory" || dimNow[i] < 0.5) continue;
      const s = toScreen(i);
      if (!s) continue;
      const d = Math.hypot(s.x - x, s.y - y);
      if (d >= bestD) continue;
      if (orbAt && Math.hypot(s.x - orbAt.x, s.y - orbAt.y) < corePx && Math.hypot(live[i * 3] - camera.position.x, live[i * 3 + 1] - camera.position.y, live[i * 3 + 2] - camera.position.z) > camera.position.length() - 0.5 * ORB_SCALE) continue;
      (best = i), (bestD = d);
    }
    if (best < 0 && hovered < 0) return;
    hovered = best;
    canvas.style.cursor = best >= 0 ? "pointer" : "";
    ev.hover?.(best >= 0 ? space.points[best] : null, clientX, clientY);
  };
  const onLeave = () => {
    if (hovered >= 0) (hovered = -1), (canvas.style.cursor = ""), ev.hover?.(null, 0, 0);
  };
  canvas.addEventListener("pointerleave", onLeave);

  // ── orb ──
  let orb: Parameters<OrbHost["attach"]>[0] | null = null;
  const orbHost: OrbHost = {
    renderer,
    scale: ORB_SCALE,
    camera,
    attach(o) {
      orb = o;
      // its glow is a halo round the core, not a disc through it: the occluder mustn't cut its middle out
      o.scene.traverse((x) => {
        if ((x as THREE.Sprite).isSprite && x.position.lengthSq() === 0) ((x as THREE.Sprite).material.depthTest = false);
      });
      return () => void (orb === o && (orb = null));
    },
  };
  let orbAt: { x: number; y: number; s: number } | null = null;

  // ── size ──
  let W = 1, H = 1;
  const resize = () => {
    W = Math.max(1, el.clientWidth);
    H = Math.max(1, el.clientHeight);
    renderer.setSize(W, H, false);
    camera.aspect = W / H;
    camera.updateProjectionMatrix();
    U.uScale.value = (H * px) / (2 * Math.tan(((FOV * Math.PI) / 180) / 2));
  };
  const ro = new ResizeObserver(resize);
  ro.observe(el);
  resize();

  // ── frame loop ──
  const debug: Record<string, unknown> = { frames: 0, orbits: 0, fps: 0, focus: null, labels: 0, contexts: 1, pulses: 0, spinning: false };
  let raf = 0, last = 0, fpsAt = performance.now(), fpsFrames = 0, ambientAt = 0, garthAt = 0;
  /** G.A.R.T.H. mid-turn (thinking or speaking): it fires out from the centre while it is. */
  let garthBusy = false;
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  const frame = (now: number) => {
    raf = requestAnimationFrame(frame);
    if (now - last < 15) return; // ~60fps cap on high-refresh displays, as the orb has
    const dt = Math.min(0.05, (now - last) / 1000);
    last = now;
    if (document.hidden) return;
    debug.frames = (debug.frames as number) + 1;
    fpsFrames++;
    if (now - fpsAt > 1000) {
      debug.fps = Math.round((fpsFrames * 1000) / (now - fpsAt));
      fpsAt = now;
      fpsFrames = 0;
    }
    const calm = reducedMotion.matches;
    const motion = calm ? 0.15 : 1; // reduced motion: everything still there, barely moving
    debug.motion = motion;
    const t = now / 1000;

    // places: ease from where things were to where the layout put them; then drift and swarm round them
    const k = Math.min(1, (now - tweenAt) / TWEEN_MS);
    if (k < 1) {
      const e = ease(k);
      for (let i = 0; i < n * 3; i++) cur[i] = from[i] + (to[i] - from[i]) * e;
    }
    if (pointsObj && plan) {
      driftInto(plan, cur, t, motion, live);
      pointsObj.geometry.getAttribute("position").needsUpdate = true;
    }

    // brightness and size: status, shimmer, breathing, growing in, a finished task's flash, focus
    let dimming = false;
    if (space && pointsObj) {
      const bright = pointsObj.geometry.getAttribute("aBright") as THREE.BufferAttribute;
      const size = pointsObj.geometry.getAttribute("aSize") as THREE.BufferAttribute;
      const settle = Math.pow(0.25, dt); // a flash fades over a second or two
      for (let i = 0; i < n; i++) {
        const p = space.points[i];
        const want = !focusCloud || p.cloud === focusCloud || p.id === selectedId || litWith.has(i) ? 1 : DIM;
        if (Math.abs(dimNow[i] - want) > 0.004) {
          dimNow[i] += (want - dimNow[i]) * 0.12;
          dimming = true;
        } else dimNow[i] = want;
        const ph = phase[i];
        // running: a clear heartbeat in size and light, with a shimmer on top; waiting on the operator: a slow, strong
        // on-off blink (every two seconds), so the two never read alike; everything else just breathes
        const beat = Math.sin((t * Math.PI * 2) / 1.3 + ph);
        const blink = 0.5 + 0.5 * Math.tanh(4 * Math.sin(t * Math.PI));
        const pl = calm
          ? 0
          : pulse[i] === 1
            ? 0.3 * beat + 0.1 * Math.sin(t * 11.3 + ph * 3) * Math.sin(t * 3.1 + ph)
            : pulse[i] === 2
              ? -0.75 + 1.6 * blink
              : 0;
        const breath = calm ? 1 : pulse[i] === 1 ? 1 + 0.22 * beat : pulse[i] === 2 ? 1 + 0.12 * blink : 1 + 0.07 * motion * Math.sin(t * 0.9 + ph * 1.7);
        const g = calm ? 1 : grow(Math.max(0, Math.min(1, (now - born[i]) / GROW_MS)));
        const f = flash[i];
        if (f > 0.001) flash[i] *= settle;
        else flash[i] = 0;
        bright.setX(i, (baseBright[i] * (1 + pl) * (p.id === selectedId ? 1.3 : 1) + 0.9 * f) * dimNow[i] * Math.min(1, g * 1.4));
        size.setX(i, sizeBase[i] * breath * g * (1 + 0.5 * f));
      }
      bright.needsUpdate = true;
      size.needsUpdate = true;
      // halos round live tasks and sessions: a ring pinging out while running, a steady ring blinking while waiting
      let h = 0;
      for (let i = 0; i < n && h < HALOS; i++) {
        if (!pulse[i]) continue;
        const ring = sizeBase[i] * 1.4;
        let hs: number, hb: number;
        if (pulse[i] === 1) {
          const k = calm ? 0.35 : ((now / PING_MS + phase[i] / 6.2832) % 1 + 1) % 1;
          hs = ring * (1.2 + 2.6 * k);
          hb = 1.3 * Math.pow(1 - k, 1.4);
        } else {
          hs = ring * 2;
          hb = calm ? 0.9 : 0.25 + 1.1 * (0.5 + 0.5 * Math.tanh(4 * Math.sin((now / 1000) * Math.PI)));
        }
        hPos.set([live[i * 3], live[i * 3 + 1], live[i * 3 + 2]], h * 3);
        hCol.set([colour[i * 3], colour[i * 3 + 1], colour[i * 3 + 2]], h * 3);
        hSize[h] = hs;
        hBright[h] = hb * dimNow[i];
        h++;
      }
      for (let j = h; j < HALOS; j++) hBright[j] = 0;
      for (const name of ["position", "aColor", "aSize", "aBright"]) haloGeo.getAttribute(name).needsUpdate = true;
      debug.halos = h;
      const pts = space.points;
      xorbs.frame(
        t, dt, live,
        (i) => pts[i].r,
        (i) => dimNow[i] * (calm ? 1 : Math.min(1, grow(Math.max(0, Math.min(1, (now - born[i]) / GROW_MS))))),
        (i) => !!expertBusy[i],
        (i) => expertNotes[i],
        motion,
      );
    }
    if (linesObj) {
      // fibres follow their drifting ends every frame, bowed; their light when something dims, grows in, or fires
      const S = FIBRE_STEPS, m = lineIdx.length / 2;
      const pos = linesObj.geometry.getAttribute("position") as THREE.BufferAttribute;
      const pa = pos.array as Float32Array;
      for (let l = 0; l < m; l++) {
        for (let s = 0; s < S; s++) {
          onFibre(l, s / S, pa, (l * S + s) * 6);
          onFibre(l, (s + 1) / S, pa, (l * S + s) * 6 + 3);
        }
      }
      pos.needsUpdate = true;
      let firing = false;
      for (let l = 0; l < m && !firing; l++) firing = excite[l * 2] > 0;
      if (dimming || linesDirty || k < 1 || firing || wasFiring) {
        const col = linesObj.geometry.getAttribute("color") as THREE.BufferAttribute;
        const ca = col.array as Float32Array;
        for (let l = 0; l < m; l++) {
          const a = lineIdx[l * 2], b = lineIdx[l * 2 + 1];
          // a fibre grows in with the newer of its ends
          const g = calm ? 1 : Math.min(1, Math.max(0, (now - Math.max(born[a], born[b])) / GROW_MS));
          const d = Math.min(dimNow[a], dimNow[b]) * g;
          const ex = excite[l * 2], at = excite[l * 2 + 1];
          for (let v = 0; v < S * 2; v++) {
            const t = (Math.floor(v / 2) + (v % 2)) / S;
            // a fibre tapers: brighter where it leaves a node, faint in the middle; and lit up round a spike on it
            const taper = 0.4 + 0.6 * Math.pow(Math.abs(2 * t - 1), 1.6);
            const spike = ex > 0 ? ex * 10 * Math.exp(-Math.pow((t - at) / 0.14, 2)) : 0;
            const o = (l * S * 2 + v) * 3;
            for (let j = 0; j < 3; j++) ca[o + j] = (lineBase[l * 6 + j] * (1 - t) + lineBase[l * 6 + 3 + j] * t) * d * (taper + spike);
          }
        }
        col.needsUpdate = true;
        linesDirty = !calm && born.some((b) => now - b < GROW_MS);
      }
      wasFiring = firing;
    }

    // firing, like neurons: running tasks fire into their run and on, G.A.R.T.H. fires out while a turn is going, and
    // something fires quietly now and then so the graph never sits dead. Spikes may pass on from node to node.
    if (space && !calm && lineIdx.length) {
      for (let i = 0; i < n; i++) {
        // a running task fires about every 0.7 s; one waiting on the operator doesn't (it blinks instead)
        if (pulse[i] !== 1 || Math.random() > dt / 0.7) continue;
        fireFrom(i, 1, 1.5, now);
      }
      const hub = space.index.get(GARTH);
      if (garthBusy && hub !== undefined && now - garthAt > 900) (garthAt = now), fireFrom(hub, 3, 1.4, now);
      if (now - ambientAt > 1100) {
        ambientAt = now;
        // quiet: a node somewhere (not a memory speck, which only receives) fires softly, and maybe passes it on
        for (let tries = 0; tries < 8; tries++) {
          const i = Math.floor(Math.random() * n);
          const p = space.points[i];
          if (p.kind === "memory" || !outward(i, -1).length) continue;
          fireFrom(i, 2, p.kind === "garth" ? 0.9 : 0.6, now);
          break;
        }
      }
    }
    runPulses(now);

    // camera: a flight, or the slow turn when nobody's touched it for a while
    if (fly) {
      const f = Math.min(1, (now - fly.t0) / fly.ms);
      const e = ease(f);
      orbit.target.lerpVectors(fly.a.target, fly.b.target, e);
      orbit.theta = fly.a.theta + (fly.b.theta - fly.a.theta) * e;
      orbit.phi = fly.a.phi + (fly.b.phi - fly.a.phi) * e;
      orbit.dist = fly.a.dist * Math.pow(fly.b.dist / fly.a.dist, e);
      if (f >= 1) (fly = null), (lastTouch = now);
    }
    const spinning = !calm && !fly && !pointers.size && now - lastTouch > IDLE_MS;
    if (spinning) orbit.theta += dt * IDLE_SPIN * Math.min(1, (now - lastTouch - IDLE_MS) / 2500); // eases in
    debug.spinning = spinning;
    const sp = Math.sin(orbit.phi);
    camera.position.set(orbit.target.x + orbit.dist * sp * Math.sin(orbit.theta), orbit.target.y + orbit.dist * Math.cos(orbit.phi), orbit.target.z + orbit.dist * sp * Math.cos(orbit.theta));
    camera.near = Math.max(0.1, orbit.dist * 0.02);
    camera.far = orbit.dist * 4 + 1500 * SCALE;
    camera.lookAt(orbit.target);
    camera.updateProjectionMatrix();
    const fogNear = orbit.dist * 0.7, fogFar = orbit.dist * 2.4 + 200 * SCALE;
    (scene.fog as THREE.Fog).near = fogNear;
    (scene.fog as THREE.Fog).far = fogFar;
    U.uFogNear.value = fogNear;
    U.uFogFar.value = fogFar;

    renderer.setViewport(0, 0, W, H);
    renderer.clear();
    renderer.render(scene, camera);

    // G.A.R.T.H.'s orb: its own scene, drawn with this camera at the origin, scaled into this world. It turns and
    // foreshortens as you orbit, and its core hides whatever is behind it (the occluder drew its depth above).
    orbAt = null;
    if (orb) {
      orb.frame(now);
      orb.scene.scale.setScalar(ORB_SCALE);
      renderer.render(orb.scene, camera);
      v.set(0, 0, 0).project(camera);
      if (v.z > -1 && v.z < 1) {
        const depth = camera.position.length();
        const s = (2 * ORB_RADIUS * ORB_SCALE * H) / (2 * Math.tan(((FOV * Math.PI) / 180) / 2) * depth);
        orbAt = { x: ((v.x + 1) / 2) * W, y: ((1 - v.y) / 2) * H, s };
      }
    }
    debug.orbAt = orbAt;

    // labels follow their points; one that would land on a label already placed waits until there's room (the
    // cloud's name goes first, then nearest the camera first), so a big cloud reads as a few names, not a pile
    const placed: Array<[number, number, number, number]> = [];
    const order = shown
      .map((l) => ({ l, s: toScreen(l.i) }))
      .sort((a, b) => (a.l.lift < 0 ? -1 : b.l.lift < 0 ? 1 : a.l.lift === 2 ? -1 : b.l.lift === 2 ? 1 : (a.s?.z ?? 2) - (b.s?.z ?? 2)));
    for (const { l, s } of order) {
      const w = (l.w ||= l.el.offsetWidth || 60), h = (l.h ||= l.el.offsetHeight || 12); // measured once
      const sub = l.lift === 2; // an Expert's line, centred under it
      const box: [number, number, number, number] | null = s && (l.lift < 0 ? [s.x - w / 2, s.y - 3.1 * h, w, h] : sub ? [s.x - w / 2, s.y + 16, w, h] : [s.x + 9, s.y - h / 2, w, h]);
      const clash = !box || placed.some(([x, y, bw, bh]) => box[0] < x + bw + 4 && x < box[0] + box[2] + 4 && box[1] < y + bh + 2 && y < box[1] + box[3] + 2);
      l.el.style.visibility = clash ? "hidden" : "visible";
      if (clash || !s) continue;
      placed.push(box!);
      l.el.style.transform = l.lift < 0 ? `translate(${s.x}px, ${s.y}px) translate(-50%, -260%)` : sub ? `translate(${s.x}px, ${s.y + 16}px) translate(-50%, 0)` : `translate(${s.x + 9}px, ${s.y}px) translate(0, -50%)`;
    }
    debug.labelsShown = placed.length;
  };
  raf = requestAnimationFrame(frame);

  const dispose = () => {
    cancelAnimationFrame(raf);
    ro.disconnect();
    canvas.removeEventListener("pointerdown", onDown);
    canvas.removeEventListener("pointermove", onMove);
    canvas.removeEventListener("pointerup", onUp);
    canvas.removeEventListener("pointercancel", onUp);
    canvas.removeEventListener("wheel", onWheel);
    canvas.removeEventListener("contextmenu", onMenu);
    canvas.removeEventListener("pointerleave", onLeave);
    canvas.removeEventListener("webglcontextlost", onLost);
    pointsObj?.geometry.dispose();
    linesObj?.geometry.dispose();
    pulseGeo.dispose();
    xorbs.dispose();
    haloGeo.dispose();
    haloMat.dispose();
    pointMat.dispose();
    occluder.geometry.dispose();
    (occluder.material as THREE.Material).dispose();
    lineMat.dispose();
    // give the context back now, not whenever it's collected: a browser allows only so many, and losing them by
    // eviction can get the page's WebGL blocked (its lost-context listener is already gone, so this isn't a failure)
    renderer.forceContextLoss();
    renderer.dispose();
    canvas.remove();
    labels.remove();
  };

  /** Where a point is on screen now, for the browser checks. */
  debug.project = (id: string) => {
    const i = space?.index.get(id);
    if (i === undefined) return null;
    const s = toScreen(i);
    const r = canvas.getBoundingClientRect();
    return s && { x: s.x + r.left, y: s.y + r.top };
  };
  /** Where a point is in the world now, drift included. */
  debug.at = (id: string) => {
    const i = space?.index.get(id);
    return i === undefined ? null : [live[i * 3], live[i * 3 + 1], live[i * 3 + 2]];
  };
  debug.camera = () => ({ theta: orbit.theta, phi: orbit.phi, dist: orbit.dist, target: orbit.target.toArray() });
  debug.points = () => n;
  debug.reach = reach;
  debug.overview = home;
  /** How a point is drawn right now: its size (world units) and brightness, as the GPU gets them. */
  debug.look = (id: string) => {
    const i = space?.index.get(id);
    if (i === undefined || !pointsObj) return null;
    return { size: pointsObj.geometry.getAttribute("aSize").getX(i), bright: pointsObj.geometry.getAttribute("aBright").getX(i) };
  };
  /** Browser checks only: show a task as if it had this status (null: its own again). */
  debug.pretend = (id: string, status: TaskStatus | null) => {
    if (status) pretend.set(id, status);
    else pretend.delete(id);
    if (lastSnap) setStatus(lastSnap, selectedId);
  };

  const tookTap = () => performance.now() - pickedAt < 500;
  const setMemory = (m: RunMemory) => {
    runMemory = m;
    if (lastSnap) setStatus(lastSnap, selectedId);
  };
  /** Where a task's speck of one kind is on screen now, for the browser checks. */
  debug.speck = (taskId: string, kind: MemoryKind) => (debug.project as (id: string) => unknown)(`${taskId}#${kind}`);
  debug.taskEvent = taskEvent;
  debug.setGarth = setGarth;
  return { orbHost, setSpace, setStatus, setMemory, focus, home, closeIn, reach, taskEvent, setGarth, tookTap, dispose, debug };
}
