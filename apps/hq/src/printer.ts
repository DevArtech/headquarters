import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import type { Duplex } from "node:stream";
import type { Hono } from "hono";
import { CameraHub, printerFfmpegSpawn } from "./printer-camera.js";
import { connectPacket, DISCONNECT, MqttParser, PINGREQ, publishPacket, subscribePacket } from "./printer-mqtt.js";
import { PRINTER_VIEW_PATHS, PRINTER_VIEWS, printerPage } from "./printer-page.js";
import { readSecret } from "./secrets.js";

/**
 * The operator's Bambu Lab P2S, live: its status over local MQTT (TLS 8883), its job's picture over FTPS (990) and its
 * camera over RTSPS (322), for the /printer page (printer-page.ts) a canvas embed shows. The settings are
 * ~/.hq-secrets/bambu-printer.json {host, accessCode}. The access code and the printer's serial never leave this
 * module: not to a page, not to a log. The serial is the CN of the printer's own TLS certificate.
 */

export interface PrinterConfig { host: string; accessCode: string }
export const PRINTER_CONFIG_FILE = "bambu-printer.json";

export function readPrinterConfig(): PrinterConfig | undefined {
  const c = readSecret<Partial<PrinterConfig>>(PRINTER_CONFIG_FILE);
  return c && typeof c.host === "string" && c.host && typeof c.accessCode === "string" && c.accessCode ? { host: c.host, accessCode: c.accessCode } : undefined;
}

/** Where the pipeline's sliced jobs are (README there): a job HQ sent has its .gcode.3mf in out/. */
export const printerDir = () => process.env.HQ_PRINTER_DIR?.trim() || path.join(os.homedir(), ".local/share/hq-exp/printer");

// ───────────── status ─────────────

export type GcodeState = "IDLE" | "PREPARE" | "RUNNING" | "PAUSE" | "FINISH" | "FAILED" | "SLICING" | "UNKNOWN";
const ACTIVE = new Set(["PREPARE", "RUNNING", "PAUSE", "SLICING"]);

export interface PrinterStatus {
  connected: boolean;
  /** Why there's no status, when there isn't one. */
  problem?: string;
  updatedAt?: string;
  state: GcodeState;
  /** A job is under way: preparing, printing or paused. */
  printing: boolean;
  /** One line for people: "Printing", "Paused", "Idle: not printing" … */
  summary: string;
  job: null | {
    name: string;
    file?: string;
    percent?: number;
    layer?: number;
    totalLayers?: number;
    elapsedMin?: number;
    /** "start" when the printer gave its start time, "estimate" when worked out from percent and remaining time. */
    elapsedSource?: "start" | "estimate";
    remainingMin?: number;
    finishAt?: string;
    finished?: boolean;
  };
  temps: { nozzle?: number; nozzleTarget?: number; bed?: number; bedTarget?: number; chamber?: number };
  light: "on" | "off" | null;
  /** The filament feeding now: AMS slot (1-based, as printed on the AMS) or the external spool, its type and colour. */
  filament: null | { slot: number | "external"; type?: string; colour?: string };
  error: null | { code: string };
  /** What the controls may do now. */
  can: { pause: boolean; resume: boolean; stop: boolean; light: boolean };
}

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : undefined);
const text = (v: unknown) => (typeof v === "string" ? v.replace(/[\x00-\x1f]/g, "").trim() : undefined);
const round1 = (v: number | undefined) => (v === undefined ? undefined : Math.round(v * 10) / 10);

/** Which spool feeds the nozzle, from the report's ams block: tray_now is the global tray id (unit*4 + tray), 254 the external
 *  spool, 255 none. Colour comes as RRGGBBAA. */
export function currentFilament(r: Record<string, unknown> | undefined): PrinterStatus["filament"] {
  const ams = (r?.ams && typeof r.ams === "object" ? r.ams : undefined) as { tray_now?: unknown; ams?: unknown } | undefined;
  const now = num(ams?.tray_now);
  if (now === undefined || now === 255) return null;
  const colour = (v: unknown) => { const s = text(v); return s && /^[0-9a-f]{6}/i.test(s) ? "#" + s.slice(0, 6).toUpperCase() : undefined; };
  if (now === 254) {
    const ext = (Array.isArray(r?.vt_tray) ? r!.vt_tray[0] : r?.vt_tray) as { tray_type?: unknown; tray_color?: unknown } | undefined;
    return { slot: "external", ...(text(ext?.tray_type) ? { type: text(ext?.tray_type) } : {}), ...(colour(ext?.tray_color) ? { colour: colour(ext?.tray_color) } : {}) };
  }
  const unit = Math.floor(now / 4), tray = now % 4;
  const units = Array.isArray(ams?.ams) ? (ams!.ams as { id?: unknown; tray?: unknown }[]) : [];
  const u = units.find((x) => num(x?.id) === unit) ?? units[unit];
  const trays = Array.isArray(u?.tray) ? (u!.tray as { id?: unknown; tray_type?: unknown; tray_color?: unknown }[]) : [];
  const t = trays.find((x) => num(x?.id) === tray) ?? trays[tray];
  return { slot: now + 1, ...(text(t?.tray_type) ? { type: text(t?.tray_type) } : {}), ...(colour(t?.tray_color) ? { colour: colour(t?.tray_color) } : {}) };
}

/** The printer's error as Bambu writes it, e.g. 0500_4002. */
export const errorCode = (n: number) => {
  const h = (n >>> 0).toString(16).toUpperCase().padStart(8, "0");
  return `${h.slice(0, 4)}_${h.slice(4)}`;
};

/** The merged report (the "print" object of every report so far), as the page wants it. */
export function printerStatus(r: Record<string, unknown> | undefined, now: number, link: { connected: boolean; problem?: string; updatedAt?: number }): PrinterStatus {
  const raw = text(r?.gcode_state)?.toUpperCase();
  const state = (raw && ["IDLE", "PREPARE", "RUNNING", "PAUSE", "FINISH", "FAILED", "SLICING"].includes(raw) ? raw : r ? "UNKNOWN" : "UNKNOWN") as GcodeState;
  const printing = ACTIVE.has(state);
  const lights = Array.isArray(r?.lights_report) ? (r!.lights_report as { node?: unknown; mode?: unknown }[]) : [];
  const chamber = lights.find((l) => l && l.node === "chamber_light");
  const light = chamber?.mode === "on" ? "on" : chamber?.mode === "off" ? "off" : chamber ? "on" : null;
  const errNum = num(r?.print_error);
  const filament = currentFilament(r);
  const name = text(r?.subtask_name);
  const hasJob = !!name && (printing || state === "FINISH" || state === "FAILED");
  let job: PrinterStatus["job"] = null;
  if (hasJob) {
    const percent = num(r?.mc_percent);
    const remainingMin = num(r?.mc_remaining_time);
    const start = num(r?.gcode_start_time);
    let elapsedMin: number | undefined, elapsedSource: "start" | "estimate" | undefined;
    if (start && start > 1e9 && start * 1000 <= now) {
      elapsedMin = Math.round((now - start * 1000) / 60_000);
      elapsedSource = "start";
    } else if (percent !== undefined && remainingMin !== undefined && percent > 0 && percent < 100 && remainingMin > 0) {
      elapsedMin = Math.round((remainingMin * percent) / (100 - percent));
      elapsedSource = "estimate";
    }
    const finished = state === "FINISH";
    job = {
      name,
      ...(text(r?.gcode_file) ? { file: text(r?.gcode_file) } : {}),
      ...(percent !== undefined ? { percent: finished ? 100 : percent } : {}),
      ...(num(r?.layer_num) !== undefined ? { layer: num(r?.layer_num) } : {}),
      ...(num(r?.total_layer_num) ? { totalLayers: num(r?.total_layer_num) } : {}),
      ...(elapsedMin !== undefined && printing ? { elapsedMin, elapsedSource } : {}),
      ...(remainingMin !== undefined && printing ? { remainingMin } : {}),
      ...(remainingMin !== undefined && printing && state !== "PAUSE" ? { finishAt: new Date(now + remainingMin * 60_000).toISOString() } : {}),
      ...(finished ? { finished: true } : {}),
    };
  }
  const summary = !link.connected && !r ? "Can't reach the printer" :
    state === "RUNNING" ? "Printing" : state === "PAUSE" ? "Paused" : state === "PREPARE" ? "Preparing" : state === "SLICING" ? "Slicing" :
    state === "FINISH" ? "Finished: not printing" : state === "FAILED" ? "Failed: not printing" : state === "IDLE" ? "Idle: not printing" : "Unknown state";
  return {
    connected: link.connected,
    ...(link.problem ? { problem: link.problem } : {}),
    ...(link.updatedAt ? { updatedAt: new Date(link.updatedAt).toISOString() } : {}),
    state, printing, summary, job,
    temps: {
      nozzle: round1(num(r?.nozzle_temper)), nozzleTarget: round1(num(r?.nozzle_target_temper)),
      bed: round1(num(r?.bed_temper)), bedTarget: round1(num(r?.bed_target_temper)), chamber: round1(num(r?.chamber_temper)),
    },
    light,
    filament,
    error: errNum ? { code: errorCode(errNum) } : null,
    can: {
      pause: link.connected && (state === "RUNNING" || state === "PREPARE"),
      resume: link.connected && state === "PAUSE",
      stop: link.connected && printing,
      light: link.connected,
    },
  };
}

// ───────────── controls ─────────────

export const PRINTER_ACTIONS = ["pause", "resume", "stop", "light_on", "light_off"] as const;
export type PrinterAction = (typeof PRINTER_ACTIONS)[number];
export const isPrinterAction = (v: unknown): v is PrinterAction => typeof v === "string" && (PRINTER_ACTIONS as readonly string[]).includes(v);

/** The request for an action, as the printer takes it on device/<serial>/request (light.py and Bambu's own apps). */
export function controlCommand(action: PrinterAction, seq: string): Record<string, unknown> {
  if (action === "light_on" || action === "light_off")
    return { system: { sequence_id: seq, command: "ledctrl", led_node: "chamber_light", led_mode: action === "light_on" ? "on" : "off", led_on_time: 500, led_off_time: 500, loop_times: 0, interval_time: 0 } };
  return { print: { command: action, sequence_id: seq } };
}

/** Why an action can't be done in this state, or undefined if it can. */
export function controlRefusal(action: PrinterAction, s: PrinterStatus): string | undefined {
  if (!s.connected) return "the printer isn't connected";
  if (action === "pause" && !s.can.pause) return `nothing to pause: the printer is ${s.state.toLowerCase()}`;
  if (action === "resume" && !s.can.resume) return `nothing to resume: the printer is ${s.state.toLowerCase()}`;
  if (action === "stop" && !s.can.stop) return `nothing to stop: the printer is ${s.state.toLowerCase()}`;
  return undefined;
}

// ───────────── the MQTT link ─────────────

export type PrinterSocketOpen = (host: string) => Duplex;
const defaultOpen: PrinterSocketOpen = (host) => tls.connect({ host, port: 8883, rejectUnauthorized: false, timeout: 15_000 });

const LINK_TIMINGS = { idleMs: 3 * 60_000, keepAliveS: 30, pingMs: 20_000, staleMs: 75_000, firstReportMs: 8_000, replyMs: 6_000, retryMinMs: 2_000, retryMaxMs: 30_000 };

/**
 * One MQTT connection, while someone is looking (any printer route marks that). Keeps the merged report, reconnects on
 * loss with a growing pause, and closes once nobody has asked for a few minutes.
 */
export class PrinterLink {
  private sock?: ReturnType<PrinterSocketOpen>;
  private serial?: string;
  private report?: Record<string, unknown>;
  private updatedAt?: number;
  private connected = false;
  private problem?: string;
  private lastSeen = 0;
  private retryMs: number;
  private retryTimer?: NodeJS.Timeout;
  private pingTimer?: NodeJS.Timeout;
  private idleTimer?: NodeJS.Timeout;
  private lastData = 0;
  private seq = 1000 + Math.floor(Math.random() * 1000);
  private waiters = new Set<() => void>();
  private pending = new Map<string, (reply: Record<string, unknown>) => void>();
  private t: typeof LINK_TIMINGS;

  constructor(private opts: { config?: () => PrinterConfig | undefined; open?: PrinterSocketOpen; now?: () => number; timings?: Partial<typeof LINK_TIMINGS> } = {}) {
    this.t = { ...LINK_TIMINGS, ...opts.timings };
    this.retryMs = this.t.retryMinMs;
  }

  private now() {
    return this.opts.now?.() ?? Date.now();
  }

  /** Someone is looking: connect if not connected, and stay up a while longer. */
  touch() {
    this.lastSeen = this.now();
    if (!this.sock && !this.retryTimer) this.connect();
    if (!this.idleTimer) {
      this.idleTimer = setInterval(() => {
        if (this.now() - this.lastSeen > this.t.idleMs) this.close();
      }, Math.min(30_000, this.t.idleMs / 2));
      this.idleTimer.unref();
    }
  }

  get isOpen() {
    return !!this.sock;
  }

  /** Scrubs anything that might carry the code or the serial before it goes to a page or a log. */
  private scrub(s: string) {
    const cfg = this.opts.config?.() ?? readPrinterConfig();
    let out = s;
    for (const secret of [cfg?.accessCode, this.serial]) if (secret) out = out.split(secret).join("***");
    return out.slice(0, 200);
  }

  private connect() {
    const cfg = (this.opts.config ?? readPrinterConfig)();
    if (!cfg) {
      this.problem = `no printer settings: ${PRINTER_CONFIG_FILE} is missing from the secrets folder`;
      this.wake();
      return;
    }
    let sock: ReturnType<PrinterSocketOpen>;
    try {
      sock = (this.opts.open ?? defaultOpen)(cfg.host);
    } catch (e) {
      this.lost(this.scrub((e as Error).message));
      return;
    }
    this.sock = sock;
    const parser = new MqttParser();
    const start = () => {
      const cn = (sock as Partial<tls.TLSSocket>).getPeerCertificate?.()?.subject?.CN;
      this.serial = typeof cn === "string" && /^[A-Za-z0-9]{6,40}$/.test(cn) ? cn : undefined;
      if (!this.serial) return this.drop(sock, "the printer's certificate has no serial");
      sock.write(connectPacket({ clientId: `hq-panel-${process.pid}`, username: "bblp", password: cfg.accessCode, keepAlive: this.t.keepAliveS }));
    };
    if (this.opts.open) queueMicrotask(start);
    else sock.once("secureConnect", start);
    this.lastData = this.now();
    sock.on("data", (chunk: Buffer) => {
      this.lastData = this.now();
      let packets;
      try {
        packets = parser.push(chunk);
      } catch (e) {
        return this.drop(sock, (e as Error).message);
      }
      for (const p of packets) {
        if (p.type === "connack") {
          if (p.rc !== 0) return this.drop(sock, p.rc === 4 || p.rc === 5 ? "the printer refused the access code" : `the printer refused the connection (${p.rc})`);
          this.connected = true;
          this.problem = undefined;
          this.retryMs = this.t.retryMinMs;
          sock.write(subscribePacket(1, `device/${this.serial}/report`));
          this.publish({ pushing: { sequence_id: String(this.nextSeq()), command: "pushall" } });
        } else if (p.type === "publish") this.onReport(p.payload);
      }
    });
    sock.on("error", (e: Error) => this.drop(sock, this.scrub(e.message)));
    sock.on("timeout", () => this.drop(sock, "the printer didn't answer"));
    sock.on("close", () => this.drop(sock, "the connection closed"));
    this.pingTimer = setInterval(() => {
      if (this.now() - this.lastData > this.t.staleMs) return this.drop(sock, "the printer went quiet");
      if (this.connected) sock.write(PINGREQ);
    }, this.t.pingMs);
    this.pingTimer.unref();
  }

  private nextSeq() {
    return ++this.seq;
  }

  private publish(msg: unknown) {
    if (!this.sock || !this.serial) throw new Error("the printer isn't connected");
    this.sock.write(publishPacket(`device/${this.serial}/request`, JSON.stringify(msg)));
  }

  private onReport(payload: Buffer) {
    let d: Record<string, unknown>;
    try {
      d = JSON.parse(payload.toString("utf8"));
    } catch {
      return;
    }
    for (const part of ["print", "system"] as const) {
      const o = d[part] as Record<string, unknown> | undefined;
      if (!o || typeof o !== "object") continue;
      const seq = typeof o.sequence_id === "string" || typeof o.sequence_id === "number" ? String(o.sequence_id) : undefined;
      if (seq && this.pending.has(seq) && o.command !== "push_status") this.pending.get(seq)!(o);
      if (part === "print" && (o.command === "push_status" || "gcode_state" in o)) {
        this.report = { ...this.report, ...o };
        this.updatedAt = this.now();
        this.wake();
      }
    }
  }

  private drop(sock: ReturnType<PrinterSocketOpen>, why: string) {
    if (this.sock !== sock) return;
    try {
      if (this.connected) sock.write(DISCONNECT);
    } catch {
      /* closing anyway */
    }
    sock.destroy();
    this.lost(why);
  }

  private lost(why: string) {
    this.sock = undefined;
    this.connected = false;
    this.problem = why;
    clearInterval(this.pingTimer);
    this.wake(); // a page waiting for the first report hears why there isn't one
    // still wanted: try again, a little later each time
    if (this.now() - this.lastSeen <= this.t.idleMs && !this.retryTimer) {
      this.retryTimer = setTimeout(() => {
        this.retryTimer = undefined;
        if (this.now() - this.lastSeen <= this.t.idleMs) this.connect();
      }, this.retryMs);
      this.retryTimer.unref();
      this.retryMs = Math.min(this.retryMs * 2, this.t.retryMaxMs);
    }
  }

  /** Nobody is looking: hang up and forget nothing but the connection. */
  close() {
    clearInterval(this.idleTimer);
    this.idleTimer = undefined;
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    const sock = this.sock;
    this.lastSeen = 0;
    if (sock) {
      this.sock = undefined;
      this.connected = false;
      clearInterval(this.pingTimer);
      try {
        sock.write(DISCONNECT);
      } catch {
        /* closing anyway */
      }
      sock.destroy();
    }
  }

  private wake() {
    for (const w of [...this.waiters]) w();
  }

  private waitReport(ms: number) {
    if (this.report || (!this.sock && this.problem)) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.waiters.delete(done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.waiters.add(done);
    });
  }

  async status(): Promise<PrinterStatus> {
    this.touch();
    await this.waitReport(this.t.firstReportMs);
    return printerStatus(this.report, this.now(), { connected: this.connected, problem: this.problem, updatedAt: this.updatedAt });
  }

  /** The raw merged report, for the job picture's file name. Never sent to a page as is. */
  current() {
    return this.report;
  }

  async control(action: PrinterAction): Promise<{ ok: boolean; reply?: Record<string, unknown>; error?: string; sent?: boolean }> {
    const s = await this.status();
    const refused = controlRefusal(action, s);
    if (refused) return { ok: false, error: refused };
    const seq = String(this.nextSeq());
    const reply = new Promise<Record<string, unknown> | undefined>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(seq);
        resolve(undefined);
      }, this.t.replyMs);
      this.pending.set(seq, (r) => {
        clearTimeout(timer);
        this.pending.delete(seq);
        resolve(r);
      });
    });
    this.publish(controlCommand(action, seq));
    const r = await reply;
    if (!r) return { ok: true, sent: true, error: "sent; the printer didn't confirm in time" };
    // only what says how it went: never the whole object
    const picked: Record<string, unknown> = {};
    for (const k of ["command", "result", "reason", "err_code", "led_mode"]) if (r[k] !== undefined) picked[k] = typeof r[k] === "string" ? this.scrub(r[k] as string) : r[k];
    const ok = picked.result === undefined || String(picked.result).toLowerCase() === "success";
    return { ok, sent: true, reply: picked };
  }
}

// ───────────── the job's picture ─────────────

/** A name from the printer, safe to put in an FTP command or a file name: no control characters and no "..". */
export const safeJobName = (s: string | undefined) => (s && s.length <= 200 && !/[\x00-\x1f]/.test(s) && !s.split("/").includes("..") ? s : undefined);

/** Where the job's file may be: HQ's own copy first, then the printer's USB stick. */
export function jobPictureSources(report: Record<string, unknown> | undefined): { local: string[]; remote: string[] } | undefined {
  // the raw names, not text()'s cleaned ones: a name with a control character in it is refused, not repaired
  const raw = (v: unknown) => (typeof v === "string" ? v.trim() : undefined);
  const name = safeJobName(raw(report?.subtask_name));
  if (!name) return undefined;
  const file = safeJobName(raw(report?.gcode_file));
  const local = name.includes("/") ? [] : [`${name}.gcode.3mf`];
  if (file && !file.includes("/") && file.endsWith(".3mf") && !local.includes(file)) local.push(file);
  const remote: string[] = [];
  if (file?.endsWith(".3mf")) remote.push(file.startsWith("/") ? file : `/${file}`);
  if (!name.includes("/")) for (const r of [`/${name}.gcode.3mf`, `/cache/${name}.gcode.3mf`]) if (!remote.includes(r)) remote.push(r);
  return { local, remote };
}

/** Reads the settings itself, so the code never passes through an argument. Prints the PNG's bytes, or exits 3. */
const PICTURE_PY = String.raw`
import ftplib, json, os, re, ssl, sys, tempfile, zipfile
cfg_file, out_dir, src = sys.argv[1], sys.argv[2], json.loads(sys.argv[3])
def pick(z):
    ns = set(z.namelist())
    for n in sorted(ns):
        m = re.fullmatch(r"Metadata/plate_(\d+)\.gcode", n)
        if m and f"Metadata/plate_{m.group(1)}.png" in ns: return z.read(f"Metadata/plate_{m.group(1)}.png")
    plates = sorted(n for n in ns if re.fullmatch(r"Metadata/plate_\d+\.png", n))
    return z.read(plates[0]) if plates else None
def done(png):
    if png: sys.stdout.buffer.write(png); sys.exit(0)
for name in src["local"]:
    p = os.path.join(out_dir, name)
    if os.path.isfile(p):
        try:
            with zipfile.ZipFile(p) as z: done(pick(z))
        except zipfile.BadZipFile: pass
cfg = json.load(open(cfg_file))
ctx = ssl.create_default_context(); ctx.check_hostname = False; ctx.verify_mode = ssl.CERT_NONE
class F(ftplib.FTP_TLS):
    def __init__(s, *a, **k): super().__init__(*a, **k); s._sock = None
    @property
    def sock(s): return s._sock
    @sock.setter
    def sock(s, v):
        if v is not None and not isinstance(v, ssl.SSLSocket): v = s.context.wrap_socket(v, server_hostname=s.host)
        s._sock = v
    def ntransfercmd(s, cmd, rest=None):
        conn, size = ftplib.FTP.ntransfercmd(s, cmd, rest)
        if s._prot_p: conn = s.context.wrap_socket(conn, server_hostname=s.host, session=s.sock.session)
        return conn, size
try:
    f = F(context=ctx, timeout=30); f.connect(cfg["host"], 990); f.login("bblp", cfg["accessCode"]); f.prot_p()
except Exception:
    sys.exit(4)
for name in src["remote"]:
    try:
        size = f.size(name)
        if size is None or size > 300 * 1024 * 1024: continue
        with tempfile.TemporaryFile() as t:
            f.retrbinary("RETR " + name, t.write)
            t.seek(0)
            with zipfile.ZipFile(t) as z: png = pick(z)
        if png:
            try: f.quit()
            except Exception: pass
            done(png)
    except Exception:
        continue
sys.exit(3)
`;

export type PictureFetch = (src: { local: string[]; remote: string[] }) => Promise<Buffer | undefined>;

const pythonPicture: PictureFetch = (src) =>
  new Promise((resolve) => {
    const cfgFile = path.join(process.env.HQ_SECRETS_DIR?.trim() || path.join(os.homedir(), ".hq-secrets"), PRINTER_CONFIG_FILE);
    const child = spawn(process.env.HQ_PYTHON || "python3", ["-I", "-c", PICTURE_PY, cfgFile, path.join(printerDir(), "out"), JSON.stringify(src)], { stdio: ["ignore", "pipe", "ignore"] });
    const chunks: Buffer[] = [];
    let size = 0;
    child.stdout.on("data", (c: Buffer) => {
      size += c.length;
      if (size > 20 * 1024 * 1024) child.kill("SIGKILL");
      else chunks.push(c);
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), 120_000);
    child.on("error", () => resolve(undefined));
    child.on("close", (code) => {
      clearTimeout(timer);
      const png = Buffer.concat(chunks);
      resolve(code === 0 && png.length > 8 && png[0] === 0x89 && png.subarray(1, 4).toString() === "PNG" ? png : undefined);
    });
  });

/** One picture per job, kept; a miss is remembered for a minute so a polling page can't hammer the printer's FTP. */
export class JobPictures {
  private cache = new Map<string, { png?: Buffer; at: number }>();
  private inflight = new Map<string, Promise<Buffer | undefined>>();
  constructor(private fetch: PictureFetch = pythonPicture, private now = () => Date.now()) {}

  async get(report: Record<string, unknown> | undefined): Promise<Buffer | undefined> {
    const src = jobPictureSources(report);
    if (!src) return undefined;
    const key = JSON.stringify(src);
    const hit = this.cache.get(key);
    if (hit && (hit.png || this.now() - hit.at < 60_000)) return hit.png;
    let p = this.inflight.get(key);
    if (!p) {
      p = this.fetch(src).finally(() => this.inflight.delete(key));
      this.inflight.set(key, p);
    }
    const png = await p;
    this.cache.set(key, { png, at: this.now() });
    if (this.cache.size > 8) this.cache.delete(this.cache.keys().next().value!);
    return png;
  }
}

// ───────────── routes ─────────────

let link: PrinterLink | undefined;
let pictures: JobPictures | undefined;
let camera: CameraHub | undefined;

/** Stops the camera and the MQTT link, for a clean shutdown. */
export function stopPrinter() {
  camera?.stop();
  link?.close();
}

/**
 * The routes. All but the page are under /api/, behind HQ's normal auth; the page checks the sign-in itself (pageOk).
 * The camera's URL holds the access code, so it lives only in ffmpeg's arguments (printer-camera.ts).
 */
export function printerRoutes(app: Hono, deps: { pageOk: (cookie?: string, authorization?: string) => boolean }) {
  link ??= new PrinterLink();
  pictures ??= new JobPictures();
  camera ??= new CameraHub({ spawn: printerFfmpegSpawn(readPrinterConfig) });
  const L = link, P = pictures, C = camera;
  const noStore = { "cache-control": "no-store" };

  // the combined page and each piece on its own, for a canvas window apiece
  for (const view of PRINTER_VIEWS)
    app.get(PRINTER_VIEW_PATHS[view], (c) => {
      if (!deps.pageOk(c.req.header("cookie"), c.req.header("authorization"))) return c.redirect("/login", 303);
      return c.html(printerPage(view), 200, { ...noStore, "referrer-policy": "same-origin" });
    });

  app.get("/api/printer/status", async (c) => c.json(await L.status(), 200, noStore));

  app.get("/api/printer/job.png", async (c) => {
    const s = await L.status();
    if (!s.job) return c.json({ error: "no job: the printer isn't printing" }, 404, noStore);
    const png = await P.get(L.current());
    if (!png) return c.json({ error: "the job's picture couldn't be found" }, 404, noStore);
    return c.body(new Uint8Array(png), 200, { "content-type": "image/png", "cache-control": "private, max-age=60", "x-content-type-options": "nosniff", "content-security-policy": "sandbox" });
  });

  app.get("/api/printer/camera.mjpeg", (c) => {
    if (c.req.method !== "GET") return c.body(null, 405); // a HEAD would start the camera
    L.touch();
    const opened = C.open();
    if (!opened.ok) return c.json({ error: opened.error }, 503, noStore);
    const outgoing = (c.env as { outgoing?: { once(e: "close", f: () => void): void } } | undefined)?.outgoing;
    outgoing?.once("close", opened.leave);
    return new Response(opened.stream, {
      headers: { ...noStore, "content-type": `multipart/x-mixed-replace; boundary=${opened.boundary}`, "x-content-type-options": "nosniff", "content-security-policy": "sandbox" },
    });
  });

  app.get("/api/printer/camera.jpg", async (c) => {
    if (c.req.method !== "GET") return c.body(null, 405);
    L.touch();
    const frame = await C.frame().catch((e: Error) => e);
    if (frame instanceof Error) return c.json({ error: frame.message }, 503, noStore);
    return c.body(new Uint8Array(frame), 200, { ...noStore, "content-type": "image/jpeg", "x-content-type-options": "nosniff", "content-security-policy": "sandbox" });
  });

  app.post("/api/printer/control", async (c) => {
    const body = await c.req.json<{ action?: unknown; confirm?: unknown }>().catch(() => ({}) as { action?: unknown; confirm?: unknown });
    if (!isPrinterAction(body.action)) return c.json({ error: `action is one of ${PRINTER_ACTIONS.join(", ")}` }, 400, noStore);
    // the page asks twice before it sends this; a caller that skipped that has to say so
    if (body.action === "stop" && body.confirm !== true) return c.json({ error: "stop ends the print for good: send confirm: true" }, 400, noStore);
    const r = await L.control(body.action).catch((e: Error) => ({ ok: false, error: e.message }) as { ok: boolean; error?: string; reply?: unknown });
    console.log(`[printer] control ${body.action}: ${r.ok ? "ok" : "not done"}${r.error ? ` (${r.error})` : ""}${r.reply ? ` reply ${JSON.stringify(r.reply)}` : ""}`);
    return c.json(r, r.ok ? 200 : 409, noStore);
  });
}
