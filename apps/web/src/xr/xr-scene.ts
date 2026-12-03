import * as THREE from "three";
import { XRControllerModelFactory } from "three/examples/jsm/webxr/XRControllerModelFactory.js";
import { XRHandModelFactory } from "three/examples/jsm/webxr/XRHandModelFactory.js";
import type { Snapshot, TaskStatus } from "@hq/protocol";
import type { OrbHost } from "../components/Orb3D";
import { KIND_COLOUR, MEMORY_COLOUR } from "../graph/graph3d-view";
import { expertHue } from "../graph/experts";
import { FINE, GARTH, ORB_BAND, SCALE, driftInto, driftPlan, fibreAt, type DriftPlan, type Space, type SpaceKind, type V3 } from "../graph/space";
import { FrameStats, Press, QUALITY, gripDrag, nodeCard, pickRay, placeInFront, roomScale, twoHandScale, wrap, yawOf, type Card, type FloorPose, type Quality, type Vec } from "./place";

/**
 * HQ in mixed reality (Settings → Display → VR / mixed reality): the 3D graph's layout (space.ts) in the operator's
 * room on a Quest, G.A.R.T.H.'s orb (Orb3D, hosted here as on the 3D graph) 1.5 m in front at eye height, and the
 * graph round it scaled to fit a living room.
 *
 * Built light for a mobile GPU: one instanced mesh of plain spheres for every node, one LineSegments for every link,
 * and three small canvas cards (a picked node, the voice panel by the orb, G.A.R.T.H.'s newest panel). No fog, no
 * additive glow on the graph, no labels until something is picked. Colour still tells kinds apart; status is
 * brightness and size, as on the page.
 *
 * Input: a controller ray (or a hand's pinch ray) picks on a quick press; holding the trigger, a pinch or A/X talks;
 * a grip drags and turns the graph, both grips scale it. The session is handed in already granted (requestSession
 * must run in the click itself).
 */

export interface XrHooks {
  /** The session ended (the operator left, or the headset was taken off for good). */
  ended(): void;
  /** Hold to talk began / ended. */
  talkStart(): void;
  talkStop(): void;
}

export interface XrScene {
  orbHost: OrbHost;
  setSpace(space: Space): void;
  setStatus(s: Snapshot): void;
  setVoice(v: { status: string; you: string; garth: string }): void;
  setBoard(b: { title: string; lines: string[] } | null): void;
  setQuality(q: Quality): void;
  end(): Promise<void>;
  debug: Record<string, unknown>;
}

const STATUS_BRIGHT: Record<TaskStatus, number> = { running: 1, needs_input: 1, queued: 0.7, reconnecting: 0.6, done: 0.55, failed: 0.45, cancelled: 0.3 };
const STATUS_SIZE: Record<TaskStatus, number> = { running: 1.7, needs_input: 1.6, queued: 1.1, reconnecting: 1, done: 0.85, failed: 0.8, cancelled: 0.7 };
/** Each kind's sphere radius in layout units (a bead the size of the page's bright core, not its glow). */
const RADIUS: Record<SpaceKind, number> = { garth: 0, outpost: 6 * SCALE * FINE, task: 4 * SCALE * FINE, agent: 4 * SCALE * FINE, memory: 1.3 * SCALE * FINE, expert: 9 * SCALE * FINE };
/** Nothing is drawn smaller than this, in metres, or picked with less reach than PICK_MIN. */
const MIN_M = 0.006, PICK_MIN = 0.02;
const ORB_RADIUS = 2.42;
const ORB_SCALE = ORB_BAND / ORB_RADIUS;
const DIM = 0.22;
const RAY_LEN = 3;

export async function startXr(session: XRSession, mode: "immersive-ar" | "immersive-vr", hooks: XrHooks, quality: Quality): Promise<XrScene> {
  let q = QUALITY[quality];
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: "high-performance" });
  renderer.setPixelRatio(1);
  renderer.setClearColor(mode === "immersive-ar" ? 0x000000 : 0x02060d, mode === "immersive-ar" ? 0 : 1); // passthrough shows through a clear alpha
  renderer.xr.enabled = true;
  renderer.xr.setFramebufferScaleFactor(q.framebuffer);
  const floor = session.enabledFeatures?.includes("local-floor") ?? true;
  renderer.xr.setReferenceSpaceType(floor ? "local-floor" : "local");
  const canvas = renderer.domElement;
  canvas.style.cssText = "position:fixed;left:0;top:0;width:1px;height:1px;opacity:0;pointer-events:none";
  document.body.appendChild(canvas);
  await renderer.xr.setSession(session);
  renderer.xr.setFoveation(q.foveation);
  // the Quest runs at 72 Hz unless asked; 90 on "high"
  try {
    const rates = session.supportedFrameRates;
    if (rates && Array.from(rates).includes(q.fps)) await session.updateTargetFrameRate?.(q.fps);
  } catch {
    /* not supported: whatever the browser picks */
  }

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(70, 1, 0.05, 50); // replaced by the headset's own while presenting
  scene.add(new THREE.HemisphereLight(0xffffff, 0x223344, 1));

  // ── the graph: world is the layout, scaled to metres and placed in the room ──
  const world = new THREE.Group();
  world.visible = false; // until the first pose places it in front of the operator
  scene.add(world);
  let fitted = 0.02; // metres per layout unit, from the layout
  let placed = false;

  const sphere = (detail: number) => new THREE.IcosahedronGeometry(1, detail);
  let nodeGeo = sphere(q.sphereDetail);
  const nodeMat = new THREE.MeshBasicMaterial({ color: 0xffffff }); // instance colours carry kind and status; no lighting to pay for
  let nodes: THREE.InstancedMesh | null = null;
  const lineMat = new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.55, depthWrite: false });
  let lines: THREE.LineSegments | null = null;
  const STEPS = 4; // each link a gently bowed fibre of this many segments, as the page draws it

  let space: Space | null = null;
  let plan: DriftPlan | null = null;
  let n = 0;
  let base = new Float32Array(0), live = new Float32Array(0), radius = new Float32Array(0), pickR = new Float32Array(0);
  let kindColour = new Float32Array(0), bright = new Float32Array(0), size = new Float32Array(0);
  let lineIdx = new Int32Array(0), lineBend = new Float32Array(0), lineCol = new Float32Array(0);
  let snap: Snapshot | null = null;
  let focusIdx = -1, hoverIdx = -1;
  let focusCloud: string | null = null;

  // the orb: Orb3D draws its own scene; it hangs here at G.A.R.T.H.'s place in the layout (the world's origin)
  const orbAnchor = new THREE.Group();
  world.add(orbAnchor);
  let orb: Parameters<OrbHost["attach"]>[0] | null = null;
  const orbHost: OrbHost = {
    renderer,
    // its point sizes: the orb's own shaders size points for its 30° camera; this keeps them in proportion in the headset
    get scale() {
      return 1.25 * ORB_SCALE * world.scale.x;
    },
    camera,
    attach(o) {
      orb = o;
      o.scene.scale.setScalar(ORB_SCALE);
      orbAnchor.add(o.scene);
      return () => {
        orbAnchor.remove(o.scene);
        if (orb === o) orb = null;
      };
    },
  };

  const colourOf = (kind: SpaceKind, memory?: string, expert?: string) =>
    kind === "memory" ? new THREE.Color(MEMORY_COLOUR[(memory ?? "read") as keyof typeof MEMORY_COLOUR])
    : kind === "expert" ? new THREE.Color().setHSL(expertHue(expert ?? "") / 360, 0.8, 0.64, THREE.SRGBColorSpace)
    : kind === "garth" ? new THREE.Color(0, 0, 0)
    : new THREE.Color(KIND_COLOUR[kind]);

  const setSpace = (next: Space) => {
    const first = !space;
    space = next;
    plan = driftPlan(next);
    n = next.points.length;
    base = new Float32Array(n * 3);
    live = new Float32Array(n * 3);
    radius = new Float32Array(n);
    pickR = new Float32Array(n);
    kindColour = new Float32Array(n * 3);
    bright = new Float32Array(n).fill(0.8);
    size = new Float32Array(n).fill(1);
    next.points.forEach((p, i) => {
      base.set(p.at, i * 3);
      live.set(p.at, i * 3);
      radius[i] = RADIUS[p.kind];
      const c = colourOf(p.kind, p.memory, p.expert);
      kindColour.set([c.r, c.g, c.b], i * 3);
    });
    if (first) {
      fitted = roomScale(next.points.map((p) => Math.hypot(...p.at)), ORB_BAND);
      world.scale.setScalar(fitted);
      debug.fitted = fitted;
    }
    if (nodes) (world.remove(nodes), nodes.dispose());
    nodes = new THREE.InstancedMesh(nodeGeo, nodeMat, Math.max(1, n));
    nodes.count = n;
    nodes.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    nodes.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(Math.max(1, n) * 3), 3).setUsage(THREE.DynamicDrawUsage);
    nodes.frustumCulled = false;
    world.add(nodes);
    // links: drawn without the hidden ones, straight ends drifting with their points
    const shown = next.lines.filter((l) => !l.hidden);
    lineIdx = new Int32Array(shown.length * 2);
    lineBend = new Float32Array(shown.length * 3);
    lineCol = new Float32Array(shown.length * 6);
    shown.forEach((l, k) => {
      const a = next.index.get(l.a)!, b = next.index.get(l.b)!;
      lineIdx[k * 2] = a;
      lineIdx[k * 2 + 1] = b;
      if (l.bend) lineBend.set(l.bend, k * 3);
      const glow = l.kind === "memory" ? 0.25 : 0.6;
      const ca = l.a === GARTH ? [0.31, 0.82, 1] : [kindColour[a * 3], kindColour[a * 3 + 1], kindColour[a * 3 + 2]];
      lineCol.set(ca.map((v) => v * glow), k * 6);
      lineCol.set([kindColour[b * 3] * glow, kindColour[b * 3 + 1] * glow, kindColour[b * 3 + 2] * glow], k * 6 + 3);
    });
    if (lines) (world.remove(lines), lines.geometry.dispose());
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.BufferAttribute(new Float32Array(shown.length * STEPS * 6), 3).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute("color", new THREE.BufferAttribute(new Float32Array(shown.length * STEPS * 6), 3).setUsage(THREE.DynamicDrawUsage));
    lines = new THREE.LineSegments(g, lineMat);
    lines.frustumCulled = false;
    world.add(lines);
    colourLines();
    if (focusIdx >= 0) focusIdx = -1;
    if (snap) setStatus(snap);
    debug.points = n;
    debug.lines = shown.length;
  };

  const setStatus = (s: Snapshot) => {
    snap = s;
    if (!space) return;
    const tasks = new Map(s.tasks.map((t) => [t.id, t]));
    const outposts = new Map(s.outposts.map((o) => [o.id, o]));
    const agents = new Map((s.agents ?? []).map((a) => [a.id, a]));
    space.points.forEach((p, i) => {
      let b = 0.8, z = 1;
      if (p.kind === "task" || p.kind === "memory") {
        const st = tasks.get(p.owner ?? p.id)?.status;
        b = st ? STATUS_BRIGHT[st] : 0.5;
        if (p.kind === "task" && st) z = STATUS_SIZE[st];
        if (p.kind === "memory") b *= 0.8;
      } else if (p.kind === "outpost") b = outposts.get(p.id)?.status === "online" ? 1 : 0.4;
      else if (p.kind === "agent") {
        const a = agents.get(p.id);
        const on = a?.status === "running" || a?.status === "starting";
        b = on ? 1 : 0.55;
        z = on ? 1.6 : 0.9;
      }
      bright[i] = b;
      size[i] = z;
    });
    if (focusIdx >= 0) showCard(focusIdx);
  };

  // ── cards: canvas textures on planes, turned to face the operator ──
  type Board = { mesh: THREE.Mesh; ctx: CanvasRenderingContext2D; tex: THREE.CanvasTexture; w: number; h: number };
  const board = (w: number, h: number, metresWide: number): Board => {
    const c = document.createElement("canvas");
    c.width = w;
    c.height = h;
    const ctx = c.getContext("2d")!;
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 4;
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(metresWide, (metresWide * h) / w), new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthWrite: false, side: THREE.DoubleSide }));
    mesh.renderOrder = 10;
    mesh.visible = false;
    scene.add(mesh);
    return { mesh, ctx, tex, w, h };
  };
  const FONT = "'JetBrains Mono', ui-monospace, monospace";
  const panel = (b: Board, accent: string) => {
    const { ctx, w, h } = b;
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = "rgba(4, 10, 20, 0.82)";
    ctx.strokeStyle = accent;
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.roundRect(4, 4, w - 8, h - 8, 18);
    ctx.fill();
    ctx.stroke();
  };
  const text = (b: Board, s: string, x: number, y: number, px: number, colour: string, weight = 400) => {
    b.ctx.font = `${weight} ${px}px ${FONT}`;
    b.ctx.fillStyle = colour;
    b.ctx.fillText(s, x, y);
  };
  const TONE: Record<Card["tone"], string> = { live: "#4fd1ff", good: "#2ee6c5", bad: "#ff5c7a", quiet: "#8aa0b8" };

  const cardBoard = board(768, 300, 0.36);
  const showCard = (i: number) => {
    const p = space?.points[i];
    const card = p && nodeCard(p.id, p.kind, snap, p.owner);
    if (!card) return void (cardBoard.mesh.visible = false);
    const accent = TONE[card.tone];
    panel(cardBoard, accent);
    let y = 64;
    for (const l of wrap(card.title, 30, 2)) (text(cardBoard, l, 32, y, 38, "#e6f0ff", 600), (y += 46));
    text(cardBoard, card.status.toUpperCase(), 32, y + 10, 26, accent, 600);
    y += 56;
    for (const l of wrap(card.line || "—", 46, 3)) (text(cardBoard, l, 32, y, 26, "rgba(222,236,255,0.82)"), (y += 34));
    cardBoard.tex.needsUpdate = true;
    cardBoard.mesh.visible = true;
  };

  const voiceBoard = board(768, 330, 0.42);
  let voice = { status: "", you: "", garth: "" };
  let statsLine = "";
  const drawVoice = () => {
    panel(voiceBoard, "#2ee6c5");
    text(voiceBoard, voice.status, 32, 56, 28, "#2ee6c5", 600);
    let y = 104;
    if (voice.you) for (const l of wrap(`You: ${voice.you}`, 46, 2)) (text(voiceBoard, l, 32, y, 26, "rgba(222,236,255,0.7)"), (y += 34));
    y += 8;
    if (voice.garth) for (const l of wrap(voice.garth, 46, 4)) (text(voiceBoard, l, 32, y, 26, "#e6f0ff"), (y += 34));
    text(voiceBoard, statsLine, 32, voiceBoard.h - 24, 20, "rgba(138,160,184,0.8)");
    voiceBoard.tex.needsUpdate = true;
    voiceBoard.mesh.visible = true;
  };
  const setVoice = (v: typeof voice) => {
    if (v.status === voice.status && v.you === voice.you && v.garth === voice.garth) return;
    voice = v;
    drawVoice();
  };

  const surfaceBoard = board(768, 420, 0.5);
  const setBoard = (b: { title: string; lines: string[] } | null) => {
    if (!b) return void (surfaceBoard.mesh.visible = false);
    panel(surfaceBoard, "#9b7bff");
    let y = 60;
    for (const l of wrap(b.title, 30, 2)) (text(surfaceBoard, l, 32, y, 36, "#e6f0ff", 600), (y += 44));
    y += 10;
    let left = 8;
    for (const line of b.lines) {
      for (const l of wrap(line, 46, Math.min(3, left))) {
        if (y > surfaceBoard.h - 30) break;
        text(surfaceBoard, l, 32, y, 26, "rgba(222,236,255,0.85)");
        y += 34;
        left--;
      }
      if (left <= 0) break;
    }
    surfaceBoard.tex.needsUpdate = true;
    surfaceBoard.mesh.visible = true;
  };

  // ── controllers and hands ──
  const controllerModels = new XRControllerModelFactory();
  const handModels = new XRHandModelFactory();
  type Hand = {
    ray: THREE.Group;
    grip: THREE.Group;
    line: THREE.Line;
    dot: THREE.Mesh;
    source: XRInputSource | null;
    press: Press;
    talking: boolean;
    buttonDown: boolean;
    squeeze: { hand: FloorPose; graph: FloorPose } | null;
  };
  const hands: Hand[] = [];
  const rayGeo = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(0, 0, 0), new THREE.Vector3(0, 0, -1)]);
  const rayMat = new THREE.LineBasicMaterial({ color: 0x4fd1ff, transparent: true, opacity: 0.7 });
  const dotGeo = new THREE.SphereGeometry(0.008, 10, 8);
  const dotMat = new THREE.MeshBasicMaterial({ color: 0x4fd1ff });
  for (let i = 0; i < 2; i++) {
    const ray = renderer.xr.getController(i);
    const line = new THREE.Line(rayGeo, rayMat);
    line.scale.z = RAY_LEN;
    ray.add(line);
    const dot = new THREE.Mesh(dotGeo, dotMat);
    dot.visible = false;
    scene.add(dot);
    scene.add(ray);
    const grip = renderer.xr.getControllerGrip(i);
    grip.add(controllerModels.createControllerModel(grip));
    scene.add(grip);
    const hand = renderer.xr.getHand(i);
    // in passthrough the real hands are right there; in VR, small spheres show where they are (nothing to download)
    if (mode === "immersive-vr") hand.add(handModels.createHandModel(hand, "spheres"));
    scene.add(hand);
    const h: Hand = { ray, grip, line, dot, source: null, press: new Press(), talking: false, buttonDown: false, squeeze: null };
    hands.push(h);
    ray.addEventListener("connected", (e) => void (h.source = (e as unknown as { data: XRInputSource }).data));
    ray.addEventListener("disconnected", () => {
      if (h.talking) (h.talking = false), hooks.talkStop();
      h.source = null;
      h.squeeze = null;
    });
    ray.addEventListener("selectstart", () => h.press.down(performance.now()));
    ray.addEventListener("selectend", () => {
      const r = h.press.up(performance.now());
      if (r === "tap") tap(h);
      else if (r === "release" && h.talking) (h.talking = false), hooks.talkStop();
    });
    ray.addEventListener("squeezestart", () => {
      h.squeeze = { hand: poseOf(h.ray), graph: graphPose() };
      twoStart = null;
    });
    ray.addEventListener("squeezeend", () => {
      h.squeeze = null;
      twoStart = null;
      // the other hand still holding carries on from here
      for (const o of hands) if (o.squeeze) o.squeeze = { hand: poseOf(o.ray), graph: graphPose() };
    });
  }
  let twoStart: { span: number; scale: number } | null = null;

  const tmpV = new THREE.Vector3(), tmpQ = new THREE.Quaternion(), tmpM = new THREE.Matrix4();
  const poseOf = (o: THREE.Object3D): FloorPose => {
    o.getWorldPosition(tmpV);
    o.getWorldQuaternion(tmpQ);
    return { at: [tmpV.x, tmpV.y, tmpV.z], yaw: yawOf([tmpQ.x, tmpQ.y, tmpQ.z, tmpQ.w]) };
  };
  const graphPose = (): FloorPose => ({ at: [world.position.x, world.position.y, world.position.z], yaw: world.rotation.y });

  /** The hand's ray, in the layout's own units (the world group's frame), for pickRay. */
  const localRay = (h: Hand): { o: Vec; d: Vec } => {
    world.updateMatrixWorld();
    tmpM.copy(world.matrixWorld).invert();
    const o = new THREE.Vector3().setFromMatrixPosition(h.ray.matrixWorld);
    const d = new THREE.Vector3(0, 0, -1).transformDirection(h.ray.matrixWorld);
    const lo = o.clone().applyMatrix4(tmpM);
    const ld = o.clone().add(d).applyMatrix4(tmpM).sub(lo).normalize();
    return { o: [lo.x, lo.y, lo.z], d: [ld.x, ld.y, ld.z] };
  };
  const skipFor = (i: number) => {
    const p = space!.points[i];
    return p.kind === "garth" || (p.kind === "memory" && !q.specks);
  };
  const aim = (h: Hand) => {
    if (!space || !placed) return -1;
    const { o, d } = localRay(h);
    return pickRay(o, d, live, pickR, skipFor);
  };
  const tap = (h: Hand) => {
    const i = aim(h);
    debug.taps = ((debug.taps as number) ?? 0) + 1;
    if (i < 0) {
      // empty space (or the orb): back to the whole graph
      focusIdx = -1;
      focusCloud = null;
      cardBoard.mesh.visible = false;
      debug.focus = null;
      return;
    }
    focusIdx = i;
    focusCloud = space!.points[i].cloud;
    debug.focus = space!.points[i].id;
    showCard(i);
  };

  // ── frame loop ──
  const stats = new FrameStats();
  const debug: Record<string, unknown> = { mode, frames: 0, fps: 0, ms: 0, quality };
  const head = new THREE.Vector3(), fwd = new THREE.Vector3();
  const m4 = new THREE.Matrix4(), pos = new THREE.Vector3(), quat = new THREE.Quaternion(), scl = new THREE.Vector3();
  const col = new THREE.Color();
  const fa: V3 = [0, 0, 0], fb: V3 = [0, 0, 0];
  let statsAt = 0;
  const motion = () => (q.drift ? 0.6 : 0);

  const faceViewer = (m: THREE.Object3D) => {
    m.lookAt(head.x, m.position.y, head.z); // upright, turned to the operator
  };

  const frame = (now: number) => {
    stats.tick(now);
    debug.frames = (debug.frames as number) + 1;
    const xrCam = renderer.xr.getCamera();
    xrCam.getWorldPosition(head);
    xrCam.getWorldDirection(fwd);
    // the first pose: the orb goes 1.5 m in front at eye height, the graph turned to face the operator
    if (!placed && space && head.lengthSq() > 0) {
      const p = placeInFront([head.x, head.y, head.z], [fwd.x, fwd.y, fwd.z]);
      world.position.set(...p.at);
      world.rotation.set(0, p.yaw, 0);
      world.visible = true;
      placed = true;
    }

    // grips: one moves and turns the graph, both scale it
    const held = hands.filter((h) => h.squeeze);
    if (held.length === 1) {
      const h = held[0];
      const g = gripDrag(h.squeeze!.graph, h.squeeze!.hand, poseOf(h.ray));
      world.position.set(...g.at);
      world.rotation.set(0, g.yaw, 0);
    } else if (held.length === 2) {
      const a = poseOf(held[0].ray).at, b = poseOf(held[1].ray).at;
      const span = Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
      twoStart ??= { span, scale: world.scale.x };
      world.scale.setScalar(twoHandScale(twoStart.scale, twoStart.span, span, fitted));
    }
    // a pick's reach: the sphere, or at least PICK_MIN metres, in layout units at the current scale
    const unit = world.scale.x;

    // nodes: drift round their places, sized and lit by status, dimmed outside the focused cloud
    if (space && nodes && plan) {
      if (q.drift) driftInto(plan, base, now / 1000, motion(), live);
      else live.set(base);
      const t = now / 1000;
      for (let i = 0; i < n; i++) {
        const p = space.points[i];
        const hidden = p.kind === "garth" || (p.kind === "memory" && !q.specks);
        const beat = snap && p.kind === "task" && size[i] > 1.5 ? 1 + 0.12 * Math.sin(t * 4.8 + i) : 1;
        let r = hidden ? 0 : Math.max(radius[i] * size[i] * beat, MIN_M / unit);
        if (i === focusIdx) r *= 1.5;
        else if (i === hoverIdx) r *= 1.3;
        pickR[i] = hidden ? 0 : Math.max(r, PICK_MIN / unit);
        pos.set(live[i * 3], live[i * 3 + 1], live[i * 3 + 2]);
        scl.setScalar(r);
        m4.compose(pos, quat.identity(), scl);
        nodes.setMatrixAt(i, m4);
        const lit = (focusCloud && p.cloud !== focusCloud ? DIM : 1) * bright[i] * (i === hoverIdx || i === focusIdx ? 1.3 : 1);
        col.setRGB(kindColour[i * 3] * lit, kindColour[i * 3 + 1] * lit, kindColour[i * 3 + 2] * lit);
        nodes.setColorAt(i, col);
      }
      nodes.instanceMatrix.needsUpdate = true;
      if (nodes.instanceColor) nodes.instanceColor.needsUpdate = true;
    }
    if (lines && space) {
      const pa = lines.geometry.getAttribute("position").array as Float32Array;
      const m = lineIdx.length / 2;
      for (let k = 0; k < m; k++) {
        const a = lineIdx[k * 2] * 3, b = lineIdx[k * 2 + 1] * 3;
        const A = live.subarray(a, a + 3), B = live.subarray(b, b + 3), bend = lineBend.subarray(k * 3, k * 3 + 3);
        for (let s = 0; s < STEPS; s++) {
          fibreAt(A, B, bend, s / STEPS, fa);
          fibreAt(A, B, bend, (s + 1) / STEPS, fb);
          pa.set(fa, (k * STEPS + s) * 6);
          pa.set(fb, (k * STEPS + s) * 6 + 3);
        }
      }
      lines.geometry.getAttribute("position").needsUpdate = true;
    }

    // hands: hold to talk (trigger, pinch, or A/X), and the ray's hover
    let hover = -1;
    for (const h of hands) {
      if (h.press.poll(now) === "hold" && !h.talking) (h.talking = true), hooks.talkStart();
      const pad = h.source?.gamepad;
      const ab = !!(pad && (pad.buttons[4]?.pressed || pad.buttons[5]?.pressed)); // A/X (and B/Y): talk while held
      if (ab && !h.buttonDown) (h.buttonDown = true), !h.talking && ((h.talking = true), hooks.talkStart());
      else if (!ab && h.buttonDown) (h.buttonDown = false), h.talking && !h.press.pressed && ((h.talking = false), hooks.talkStop());
      const live_ = !!h.source && placed;
      h.line.visible = live_;
      if (!live_) {
        h.dot.visible = false;
        continue;
      }
      const i = aim(h);
      if (i >= 0) {
        hover = i;
        tmpV.set(live[i * 3], live[i * 3 + 1], live[i * 3 + 2]).applyMatrix4(world.matrixWorld);
        h.dot.position.copy(tmpV);
        h.dot.visible = true;
        h.line.scale.z = Math.max(0.05, tmpV.distanceTo(new THREE.Vector3().setFromMatrixPosition(h.ray.matrixWorld)));
      } else {
        h.dot.visible = false;
        h.line.scale.z = RAY_LEN;
      }
      (h.line.material as THREE.LineBasicMaterial).color.set(h.talking ? 0x2ee6c5 : 0x4fd1ff);
    }
    hoverIdx = hover;
    debug.hover = hover >= 0 ? space?.points[hover].id : null;

    // cards: the picked node's beside it, the voice panel under the orb, the newest panel to its right
    if (placed) {
      world.updateMatrixWorld();
      const orbAt = new THREE.Vector3().setFromMatrixPosition(world.matrixWorld);
      const orbR = ORB_BAND * world.scale.x;
      const right = new THREE.Vector3().subVectors(orbAt, head).setY(0).normalize().cross(new THREE.Vector3(0, 1, 0));
      voiceBoard.mesh.position.copy(orbAt).add(new THREE.Vector3(0, -Math.max(0.32, orbR * 0.9), 0));
      faceViewer(voiceBoard.mesh);
      surfaceBoard.mesh.position.copy(orbAt).addScaledVector(right, Math.max(0.55, orbR * 1.6)).add(new THREE.Vector3(0, 0.05, 0));
      faceViewer(surfaceBoard.mesh);
      if (focusIdx >= 0 && cardBoard.mesh.visible) {
        tmpV.set(live[focusIdx * 3], live[focusIdx * 3 + 1], live[focusIdx * 3 + 2]).applyMatrix4(world.matrixWorld);
        const toHead = new THREE.Vector3().subVectors(head, tmpV).normalize();
        cardBoard.mesh.position.copy(tmpV).add(new THREE.Vector3(0, 0.12, 0)).addScaledVector(toHead, 0.06);
        faceViewer(cardBoard.mesh);
      }
    }

    if (now - statsAt > 1000) {
      statsAt = now;
      debug.fps = Math.round(stats.fps);
      debug.ms = Math.round(stats.ms * 10) / 10;
      const info = renderer.info.render;
      debug.calls = info.calls;
      debug.triangles = info.triangles;
      statsLine = `${debug.fps} fps · ${debug.ms} ms · ${info.calls} draws · ${q === QUALITY.low ? "low" : q === QUALITY.high ? "high" : "medium"}`;
      drawVoice();
    }

    orb?.frame(now);
    renderer.render(scene, camera);
  };
  renderer.setAnimationLoop(frame);

  const colourLines = () => {
    if (!lines) return;
    const ca = lines.geometry.getAttribute("color").array as Float32Array;
    const m = lineIdx.length / 2;
    for (let k = 0; k < m; k++)
      for (let s = 0; s < STEPS; s++)
        for (let e = 0; e < 2; e++) {
          const t = (s + e) / STEPS;
          for (let j = 0; j < 3; j++) ca[(k * STEPS + s) * 6 + e * 3 + j] = lineCol[k * 6 + j] * (1 - t) + lineCol[k * 6 + 3 + j] * t;
        }
    lines.geometry.getAttribute("color").needsUpdate = true;
  };

  const setQuality = (next: Quality) => {
    q = QUALITY[next];
    debug.quality = next;
    renderer.xr.setFoveation(q.foveation); // framebuffer size and frame rate apply from the next session
    const g = sphere(q.sphereDetail);
    if (nodes) nodes.geometry = g;
    nodeGeo.dispose();
    nodeGeo = g;
  };

  let gone = false;
  const cleanup = () => {
    if (gone) return;
    gone = true;
    renderer.setAnimationLoop(null);
    for (const h of hands) if (h.talking) (h.talking = false), hooks.talkStop();
    nodes?.dispose();
    nodeGeo.dispose();
    nodeMat.dispose();
    lines?.geometry.dispose();
    lineMat.dispose();
    rayGeo.dispose();
    rayMat.dispose();
    dotGeo.dispose();
    dotMat.dispose();
    for (const b of [cardBoard, voiceBoard, surfaceBoard]) {
      b.tex.dispose();
      b.mesh.geometry.dispose();
      (b.mesh.material as THREE.Material).dispose();
    }
    renderer.forceContextLoss();
    renderer.dispose();
    canvas.remove();
    hooks.ended();
  };
  session.addEventListener("end", cleanup, { once: true });

  drawVoice();
  // for the headless smoke test (apps/hq/test/browser/xr.ts)
  debug.worldOf = (id: string) => {
    const i = space?.index.get(id);
    if (i === undefined) return null;
    world.updateMatrixWorld();
    return new THREE.Vector3(live[i * 3], live[i * 3 + 1], live[i * 3 + 2]).applyMatrix4(world.matrixWorld).toArray();
  };
  debug.ids = (kind = "task") => space?.points.filter((p) => p.kind === kind).map((p) => p.id) ?? [];
  debug.placed = () => placed;
  debug.orb = () => !!orb;
  debug.graph = () => ({ at: world.position.toArray(), yaw: world.rotation.y, scale: world.scale.x });
  debug.boards = () => ({ card: cardBoard.mesh.visible, voice: voiceBoard.mesh.visible, surface: surfaceBoard.mesh.visible });
  debug.inputs = () => hands.map((h) => ({ connected: !!h.source, talking: h.talking, gripping: !!h.squeeze, hand: h.source?.handedness }));
  debug.end = () => session.end();
  return {
    orbHost,
    setSpace,
    setStatus,
    setVoice,
    setBoard,
    setQuality,
    async end() {
      try {
        await session.end();
      } catch {
        cleanup(); // already ending
      }
    },
    debug,
  };
}

/** What this browser can enter: mixed reality (passthrough) first, then VR, else nothing. */
export async function xrSupport(): Promise<"immersive-ar" | "immersive-vr" | null> {
  const xr = typeof navigator === "undefined" ? undefined : navigator.xr;
  if (!xr) return null;
  try {
    if (await xr.isSessionSupported("immersive-ar")) return "immersive-ar";
    if (await xr.isSessionSupported("immersive-vr")) return "immersive-vr";
  } catch {
    /* a browser that throws here can't do either */
  }
  return null;
}
