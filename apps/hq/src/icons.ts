import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

/**
 * The PWA's PNG icons (/icons/icon-192.png, /icons/icon-512.png, /icons/apple-touch-icon.png), drawn here rather
 * than kept as binaries: G.A.R.T.H.'s orb (a bright core in a wireframe shell, orbits, motes and an instrument ring; see
 * also apps/web/public/icons/icon.svg) on the UI's dark background, full-bleed, inside the central circle Android's masks keep. Rendered once per size
 * (4×4 supersampled) and cached. No dependencies: a tiny rasterizer and a PNG encoder on node:zlib.
 */
type RGB = [number, number, number];
const hex = (h: string): RGB => [parseInt(h.slice(1, 3), 16) / 255, parseInt(h.slice(3, 5), 16) / 255, parseInt(h.slice(5, 7), 16) / 255];
const mix = (a: RGB, b: RGB, t: number): RGB => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
const clamp = (v: number) => Math.min(1, Math.max(0, v));
/** A colour along gradient stops [offset, colour]. */
function ramp(stops: Array<[number, RGB]>, t: number): RGB {
  t = clamp(t);
  for (let i = 1; i < stops.length; i++) {
    const [o1, c1] = stops[i], [o0, c0] = stops[i - 1];
    if (t <= o1) return mix(c0, c1, o1 === o0 ? 1 : (t - o0) / (o1 - o0));
  }
  return stops.at(-1)![1];
}
/** Distance from p to the segment a–b. */
function segDist(px: number, py: number, ax: number, ay: number, bx: number, by: number) {
  const dx = bx - ax, dy = by - ay;
  const t = clamp(((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy));
  return Math.hypot(px - ax - t * dx, py - ay - t * dy);
}

const BG0 = hex("#0d1a30"), BG1 = hex("#03060d"), CYAN = hex("#4fd1ff"), BLUE = hex("#5aa8ff"), VIOLET = hex("#a98bff"), LILAC = hex("#dccfff"), PALE = hex("#eef2ff"), WHITE: RGB = [1, 1, 1];
const CX = 256, CY = 256;
const CORE: Array<[number, RGB]> = [[0, WHITE], [0.28, PALE], [0.62, hex("#a9b6ff")], [0.88, hex("#7d7fe8")], [1, LILAC]];

/** The wireframe shell around the core: an icosahedron, turned a little, seen flat. Same geometry as the live orb's lattice. */
const SHELL_R = 134;
const SHELL: Array<[number, number, number, number]> = (() => {
  const t = (1 + Math.sqrt(5)) / 2;
  const raw: Array<[number, number, number]> = [[-1, t, 0], [1, t, 0], [-1, -t, 0], [1, -t, 0], [0, -1, t], [0, 1, t], [0, -1, -t], [0, 1, -t], [t, 0, -1], [t, 0, 1], [-t, 0, -1], [-t, 0, 1]];
  const [ca, sa, cb, sb] = [Math.cos(0.42), Math.sin(0.42), Math.cos(0.26), Math.sin(0.26)];
  const points = raw.map(([x, y, z]) => {
    const n = Math.hypot(x, y, z);
    const x1 = (x * ca + z * sa) / n, z1 = (-x * sa + z * ca) / n, y1 = y / n; // turn around y
    return [CX + SHELL_R * x1, CY + SHELL_R * (y1 * cb - z1 * sb)] as const; // tip around x
  });
  const edges: Array<[number, number, number, number]> = [];
  const side = 2 / Math.hypot(1, t);
  for (let i = 0; i < raw.length; i++)
    for (let j = i + 1; j < raw.length; j++) {
      const a = raw[i], b = raw[j], n = Math.hypot(1, t);
      if (Math.abs(Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) / n - side) < 0.01) edges.push([points[i][0], points[i][1], points[j][0], points[j][1]]);
    }
  return edges;
})();

/** A fixed scatter of motes around the shell, like the orb's particle field. */
const MOTES: Array<[number, number, number]> = Array.from({ length: 46 }, (_, i) => {
  const a = i * 2.39996, r = 150 + ((i * 37) % 44);
  return [CX + Math.cos(a) * r, CY + Math.sin(a) * r * 0.86, 1.5 + (i % 3) * 0.7];
});

/** How far (x, y) is from an ellipse tilted by `tilt`, roughly in pixels: good enough for thin lines. */
function ellipseDist(x: number, y: number, rx: number, ry: number, tilt: number) {
  const c = Math.cos(tilt), s = Math.sin(tilt), dx = x - CX, dy = y - CY;
  const u = dx * c + dy * s, v = -dx * s + dy * c;
  const q = Math.hypot(u / rx, v / ry);
  if (q === 0) return Math.min(rx, ry);
  return Math.abs(q - 1) * Math.hypot(u, v) / q;
}

/** The icon's colour at (x, y) in a 512×512 design space: G.A.R.T.H.'s orb, inside the circle Android's masks keep. */
function shade(x: number, y: number): RGB {
  let c = ramp([[0, BG0], [1, BG1]], Math.hypot(x - CX, y - CY + 20) / 360);
  const over = (col: RGB, a: number) => (c = mix(c, col, clamp(a)));
  const dx = x - CX, dy = y - CY;
  const d = Math.hypot(dx, dy), ang = Math.atan2(dy, dx);

  if (d < 215) over(VIOLET, 0.3 * (1 - d / 215) ** 1.6); // the haze behind it all
  if (Math.abs(d - 200) <= 1.2) over(VIOLET, 0.32); // the instrument ring and its ticks
  if (d > 200 && d <= 212) {
    const step = Math.PI / 30, near = Math.abs(((ang + Math.PI) % step) - step / 2);
    if (near * d >= step * d / 2 - 1.3) over(VIOLET, 0.5);
  }
  for (const [mx, my, r] of MOTES) {
    const m = Math.hypot(x - mx, y - my);
    if (m <= r) over(CYAN, 0.75);
  }
  // the orbits: the back half first, behind the shell
  const orbit = (rx: number, ry: number, tilt: number, a: number, front: boolean) => {
    const v = -dx * Math.sin(tilt) + dy * Math.cos(tilt);
    if (front === v > 0 && ellipseDist(x, y, rx, ry, tilt) <= 1.7) over(LILAC, a);
  };
  orbit(190, 58, -0.14, 0.45, false);
  orbit(172, 112, 0.72, 0.2, false);
  if (d < SHELL_R + 4) for (const [ax, ay, bx, by] of SHELL) {
    const e = segDist(x, y, ax, ay, bx, by);
    if (e <= 2.1) over(LILAC, 0.78);
    else if (e <= 5) over(VIOLET, 0.1);
  }
  // the core: bright, a little uneven at the edge, with a soft bloom
  const edge = 74 + 3.2 * Math.sin(ang * 5 + 0.7) + 2.2 * Math.sin(ang * 9 + 2.1) + 1.4 * Math.sin(ang * 14);
  if (d > edge && d < edge + 46) over(BLUE, 0.5 * (1 - (d - edge) / 46) ** 2);
  if (d <= edge) {
    const t = d / edge;
    c = ramp(CORE, t);
    const hot = Math.hypot(x - 264, y - 262);
    if (hot < 34) over(WHITE, 0.6 * (1 - hot / 34)); // the hot centre, fading out
    if (t > 0.9) over(WHITE, ((t - 0.9) / 0.1) * 0.8); // its rim
  }
  orbit(190, 58, -0.14, 0.95, true); // the front of the main orbit crosses the core
  orbit(172, 112, 0.72, 0.28, true);
  // a bright mote riding the orbit
  const mx = CX + 190 * Math.cos(-0.14) * Math.cos(0.5) - 58 * Math.sin(-0.14) * Math.sin(0.5);
  const my = CY + 190 * Math.sin(-0.14) * Math.cos(0.5) + 58 * Math.cos(-0.14) * Math.sin(0.5);
  const md = Math.hypot(x - mx, y - my);
  if (md < 16) over(CYAN, 0.4 * (1 - md / 16));
  if (md <= 5.5) over(WHITE, 1);
  return c;
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf: Buffer) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type: string, data: Buffer) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

function render(size: number): Buffer {
  const SS = 4;
  const k = 512 / size;
  const rows = Buffer.alloc((size * 3 + 1) * size);
  for (let py = 0; py < size; py++) {
    const row = py * (size * 3 + 1);
    rows[row] = 0; // filter: none
    for (let px = 0; px < size; px++) {
      let r = 0, g = 0, b = 0;
      for (let sy = 0; sy < SS; sy++)
        for (let sx = 0; sx < SS; sx++) {
          const [cr, cg, cb] = shade((px + (sx + 0.5) / SS) * k, (py + (sy + 0.5) / SS) * k);
          r += cr, g += cg, b += cb;
        }
      const o = row + 1 + px * 3;
      rows[o] = Math.round((r / (SS * SS)) * 255);
      rows[o + 1] = Math.round((g / (SS * SS)) * 255);
      rows[o + 2] = Math.round((b / (SS * SS)) * 255);
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // truecolour RGB (the icon is opaque, full-bleed)
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([sig, chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(rows, { level: 9 })), chunk("IEND", Buffer.alloc(0))]);
}

/**
 * The notification badge: Android draws only a small icon's alpha, so an opaque icon shows as a solid blob. This is the
 * same orb in a crosshair as a white silhouette on transparency, with bolder shapes, since it shows at about 24 dp.
 */
function badgeCoverage(x: number, y: number) {
  const d = Math.hypot(x - 256, y - 256);
  if (d <= 92) return 1; // the orb
  if (Math.abs(d - 168) <= 22) return 1; // the ring
  for (const [ax, ay, bx, by] of [[256, 20, 256, 112], [256, 400, 256, 492], [20, 256, 112, 256], [400, 256, 492, 256]]) {
    if (segDist(x, y, ax, ay, bx, by) <= 22) return 1; // the crosshair
  }
  return 0;
}

function renderBadge(size: number): Buffer {
  const SS = 4;
  const k = 512 / size;
  const rows = Buffer.alloc((size * 4 + 1) * size);
  for (let py = 0; py < size; py++) {
    const row = py * (size * 4 + 1);
    rows[row] = 0; // filter: none
    for (let px = 0; px < size; px++) {
      let a = 0;
      for (let sy = 0; sy < SS; sy++) for (let sx = 0; sx < SS; sx++) a += badgeCoverage((px + (sx + 0.5) / SS) * k, (py + (sy + 0.5) / SS) * k);
      const o = row + 1 + px * 4;
      rows[o] = rows[o + 1] = rows[o + 2] = 255;
      rows[o + 3] = Math.round((a / (SS * SS)) * 255);
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // truecolour with alpha
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([sig, chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(rows, { level: 9 })), chunk("IEND", Buffer.alloc(0))]);
}

export const ICON_SIZES: Record<string, number> = { "icon-192.png": 192, "icon-512.png": 512, "apple-touch-icon.png": 180 };
const BADGE_FILE = "badge-96.png";
let badge: Buffer | undefined;
const cache = new Map<number, Buffer>();
/**
 * The full icons take seconds to rasterize, which would stall HQ's event loop (and any live call) on a first request. So
 * they're rendered ahead of time into assets/icons with renderIconFiles(), and this only reads them; if one is missing it
 * falls back to drawing it here.
 */
const ASSETS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../assets/icons");

/** The PNG for one of ICON_SIZES' file names or the notification badge, or undefined. */
export function iconPng(file: string): Buffer | undefined {
  if (file === BADGE_FILE) return (badge ??= renderBadge(96));
  const size = ICON_SIZES[file];
  if (!size) return undefined;
  if (!cache.has(size)) {
    let png: Buffer;
    try {
      png = fs.readFileSync(path.join(ASSETS, file));
    } catch {
      png = render(size);
    }
    cache.set(size, png);
  }
  return cache.get(size);
}

/** Re-render the stored icons after changing the drawing: node --import tsx -e "import('./src/icons.ts').then(m => m.renderIconFiles())" from apps/hq. */
export function renderIconFiles() {
  fs.mkdirSync(ASSETS, { recursive: true });
  for (const [file, size] of Object.entries(ICON_SIZES)) fs.writeFileSync(path.join(ASSETS, file), render(size));
}

/** The same orb as an SVG, for apps/web/public/icons/icon.svg (browser tabs and sharp scaling). */
export function iconSvg() {
  const lines = SHELL.map(([a, b, c, d]) => `<line x1="${a.toFixed(1)}" y1="${b.toFixed(1)}" x2="${c.toFixed(1)}" y2="${d.toFixed(1)}"/>`).join("");
  const motes = MOTES.map(([x, y, r]) => `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${r.toFixed(1)}"/>`).join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
<defs>
<radialGradient id="bg" cx="50%" cy="46%" r="70%"><stop offset="0" stop-color="#0d1a30"/><stop offset="1" stop-color="#03060d"/></radialGradient>
<radialGradient id="haze"><stop offset="0" stop-color="#a98bff" stop-opacity=".3"/><stop offset="1" stop-color="#a98bff" stop-opacity="0"/></radialGradient>
<radialGradient id="bloom"><stop offset=".55" stop-color="#5aa8ff" stop-opacity=".5"/><stop offset="1" stop-color="#5aa8ff" stop-opacity="0"/></radialGradient>
<radialGradient id="core"><stop offset="0" stop-color="#fff"/><stop offset=".28" stop-color="#eef2ff"/><stop offset=".62" stop-color="#a9b6ff"/><stop offset=".88" stop-color="#7d7fe8"/><stop offset="1" stop-color="#dccfff"/></radialGradient>
</defs>
<rect width="512" height="512" fill="url(#bg)"/>
<circle cx="256" cy="256" r="215" fill="url(#haze)"/>
<circle cx="256" cy="256" r="200" fill="none" stroke="#a98bff" stroke-opacity=".32" stroke-width="2.4"/>
<circle cx="256" cy="256" r="206" fill="none" stroke="#a98bff" stroke-opacity=".5" stroke-width="12" stroke-dasharray="2.6 18.97"/>
<g fill="#4fd1ff" fill-opacity=".75">${motes}</g>
<g fill="none" stroke="#dccfff" stroke-width="3.4">
<ellipse cx="256" cy="256" rx="172" ry="112" stroke-opacity=".22" transform="rotate(41.25 256 256)"/>
</g>
<g stroke="#dccfff" stroke-opacity=".78" stroke-width="4.2">${lines}</g>
<circle cx="256" cy="256" r="120" fill="url(#bloom)"/>
<circle cx="256" cy="256" r="76" fill="url(#core)"/>
<ellipse cx="256" cy="256" rx="190" ry="58" fill="none" stroke="#dccfff" stroke-opacity=".9" stroke-width="3.4" transform="rotate(-8 256 256)"/>
<circle cx="424" cy="260" r="5.5" fill="#fff"/>
</svg>
`;
}
