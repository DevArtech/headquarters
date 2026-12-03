import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { Surface, UiBlock } from "@hq/protocol";
import { Markdown } from "./Markdown";
import { activeChannelOf, CLIENT_ID, post, useStore } from "../store";

/**
 * G.A.R.T.H.'s panels for the active channel (show_ui): generative UI beside the graph. Blocks come from a
 * fixed catalog drawn in HQ's own style; an html block is G.A.R.T.H.'s own markup in a sandboxed frame.
 */
export function Surfaces() {
  const channel = useStore(activeChannelOf);
  const surfaces = channel?.surfaces ?? [];
  const column = useRef<HTMLDivElement>(null);
  const shown = !!channel && surfaces.length > 0;
  // A wheel or trackpad over a panel scrolls it by hand. The column ignores the pointer so the graph behind it stays usable, and
  // some browsers (Safari on a Mac) then don't scroll a panel at all; this does, the same in every browser.
  useEffect(() => {
    const el = column.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return; // a pinch, or a sideways scroll of a wide table: the browser's
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? el.clientHeight : 1;
      const dy = e.deltaY * unit;
      const body = (e.target as Element | null)?.closest?.(".surface-body") as HTMLElement | null;
      for (const s of [body, el]) {
        if (!s) continue;
        const room = dy > 0 ? s.scrollHeight - s.clientHeight - s.scrollTop : s.scrollTop;
        if (room > 0.5) {
          e.preventDefault();
          s.scrollTop += dy;
          return;
        }
      }
    };
    el.addEventListener("wheel", onWheel, { passive: false });

    // A finger, by hand too: the operator's phone wouldn't scroll a panel natively, though a test browser would. A drag past a
    // few pixels scrolls and is no longer a tap; on release it carries on and slows down, as a native scroll does.
    let drag: { s: HTMLElement; y: number; t: number; v: number; moved: boolean } | null = null;
    let coast = 0;
    const scrollerOf = (t: EventTarget | null) => {
      const body = (t as Element | null)?.closest?.(".surface-body") as HTMLElement | null;
      return [body, el].find((s) => s && s.scrollHeight - s.clientHeight > 0.5) ?? null;
    };
    const onStart = (e: TouchEvent) => {
      cancelAnimationFrame(coast);
      const s = e.touches.length === 1 ? scrollerOf(e.target) : null;
      drag = s ? { s, y: e.touches[0].clientY, t: performance.now(), v: 0, moved: false } : null;
    };
    const onMove = (e: TouchEvent) => {
      if (!drag || e.touches.length !== 1) return;
      const y = e.touches[0].clientY, now = performance.now(), dy = drag.y - y;
      if (!drag.moved && Math.abs(dy) < 6) return; // still a tap
      drag.moved = true;
      e.preventDefault();
      drag.s.scrollTop += dy;
      drag.v = dy / Math.max(1, now - drag.t);
      drag.y = y;
      drag.t = now;
    };
    const onEnd = () => {
      const d = drag;
      drag = null;
      if (!d?.moved) return;
      let v = d.v, last = performance.now();
      const step = (now: number) => {
        const dt = now - last;
        last = now;
        d.s.scrollTop += v * dt;
        v *= Math.pow(0.995, dt);
        if (Math.abs(v) > 0.02) coast = requestAnimationFrame(step);
      };
      coast = requestAnimationFrame(step);
    };
    el.addEventListener("touchstart", onStart, { passive: true });
    el.addEventListener("touchmove", onMove, { passive: false });
    el.addEventListener("touchend", onEnd);
    el.addEventListener("touchcancel", onEnd);
    return () => {
      cancelAnimationFrame(coast);
      el.removeEventListener("wheel", onWheel);
      el.removeEventListener("touchstart", onStart);
      el.removeEventListener("touchmove", onMove);
      el.removeEventListener("touchend", onEnd);
      el.removeEventListener("touchcancel", onEnd);
    };
  }, [shown]);
  if (!shown) return null;
  return (
    <div className="surfaces" ref={column}>
      {surfaces.map((s) => <Panel key={s.id} s={s} channelId={channel.id} />)}
    </div>
  );
}

function Panel({ s, channelId }: { s: Surface; channelId: string }) {
  const [folded, setFolded] = useState(false);
  return (
    <section className={`surface ${folded ? "folded" : ""}`}>
      <header>
        <button className="surface-title" onClick={() => setFolded((f) => !f)} title={folded ? "Expand" : "Fold"}>
          <span className="surface-tag">◆ On screen</span>
          <span className="surface-name">{s.title}</span>
        </button>
        <button className="surface-close" title="Close" aria-label="Close panel" onClick={() => fetch(`/api/channels/${channelId}/surfaces/${s.id}`, { method: "DELETE" })}>×</button>
      </header>
      {!folded && (
        <div className="surface-body">
          {s.blocks.map((b, i) => <Block key={i} b={b} channelId={channelId} />)}
        </div>
      )}
    </section>
  );
}

function Block({ b, channelId }: { b: UiBlock; channelId: string }) {
  switch (b.type) {
    case "heading":
      return <h3 className="ui-h">{b.text}</h3>;
    case "text":
      return <div className="ui-text"><Markdown text={b.text} /></div>;
    case "callout":
      return (
        <div className={`ui-callout ${b.tone}`}>
          {b.title && <b>{b.title}</b>}
          <Markdown text={b.text} />
        </div>
      );
    case "stats":
      return (
        <div className="ui-stats">
          {b.items.map((it, i) => (
            <div key={i} className={`ui-stat ${it.tone ?? ""}`}>
              <span className="k">{it.label}</span>
              <b>{it.value}</b>
              {it.hint && <span className="hint">{it.hint}</span>}
            </div>
          ))}
        </div>
      );
    case "kv":
      return (
        <div className="ui-kv">
          {b.items.map((it, i) => <div key={i} className="row"><span>{it.key}</span><b>{it.value}</b></div>)}
        </div>
      );
    case "list": {
      const L = b.ordered ? "ol" : "ul";
      return <L className="ui-list">{b.items.map((it, i) => <li key={i}>{inline(it)}</li>)}</L>;
    }
    case "steps":
      return (
        <ol className="ui-steps">
          {b.items.map((it, i) => (
            <li key={i} className={it.status ?? "pending"}>
              <i />
              <div>
                <b>{it.title}</b>
                {it.detail && <span>{inline(it.detail)}</span>}
              </div>
            </li>
          ))}
        </ol>
      );
    case "table":
      return (
        <div className="ui-table">
          <table>
            <thead><tr>{b.columns.map((c, i) => <th key={i}>{c}</th>)}</tr></thead>
            <tbody>
              {b.rows.map((r, i) => (
                <tr key={i}>{b.columns.map((_, j) => <td key={j} className={typeof r[j] === "number" ? "num" : ""}>{cell(r[j])}</td>)}</tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    case "chart":
      return <Chart b={b} />;
    case "progress": {
      const pct = Math.max(0, Math.min(100, (b.value / b.max) * 100));
      return (
        <div className={`ui-progress ${b.tone ?? ""}`}>
          <div className="row"><span>{b.label}</span><b>{Math.round(pct)}%</b></div>
          <div className="track"><i style={{ width: `${pct}%` }} /></div>
        </div>
      );
    }
    case "code":
      return <CodeBlock code={b.code} language={b.language} />;
    case "task":
      return <TaskCard id={b.taskId} />;
    case "actions":
      return <Actions items={b.items} channelId={channelId} />;
    case "html":
      return <Frame html={b.html} height={b.height} />;
    case "message":
      return <Message b={b} />;
    case "image":
      return <Image key={b.source} source={b.source} alt={b.alt} />;
    case "product":
      return <Product key={b.source} b={b} />;
    case "lyrics":
      return <Lyrics b={b} />;
  }
}

/**
 * Karaoke mode's lyrics (apps/hq/src/karaoke.ts): the current line highlighted, with two before and three after, and its
 * current word, by HQ's ESTIMATED word times, as the car shows them; with linesOnly, the current line alone. Worked out from the anchor by this
 * page's clock about seven times a second. HQ sends a new anchor only on a change or every 15 s.
 */
function Lyrics({ b }: { b: Extract<UiBlock, { type: "lyrics" }> }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!b.synced || !b.anchor.playing) return;
    const t = setInterval(() => setNow(Date.now()), 150);
    return () => clearInterval(t);
  }, [b.synced, b.anchor.playing]);
  const head = <div className="ui-lyrics-head"><b>{b.title}</b>{b.artist && <span> · {b.artist}</span>}</div>;
  if (!b.synced || !b.lines.length) {
    return (
      <div className="ui-lyrics">
        {head}
        {b.lines.map((l, i) => <div key={i} className="line">{l.text || " "}</div>)}
        {b.note && <div className="note">{b.note}</div>}
      </div>
    );
  }
  let pos = b.anchor.progressMs + (b.anchor.playing ? Math.max(0, now - b.anchor.atEpochMs) : 0);
  if (b.durationMs) pos = Math.min(pos, b.durationMs);
  let at = -1;
  for (let i = 0; i < b.lines.length && b.lines[i].t <= pos; i++) at = i;
  // lines only, as the operator can ask: the current line alone, no word highlight, as the car shows it
  const from = b.linesOnly ? Math.max(0, at) : Math.max(0, at - 2);
  const to = b.linesOnly ? Math.max(at, 0) + 1 : Math.max(at, 0) + 4;
  return (
    <div className="ui-lyrics">
      {head}
      {b.lines.slice(from, to).map((l, i) => (
        <div key={from + i} className={`line${from + i === at ? " now" : ""}`}>{from + i === at && !b.linesOnly ? <Words text={l.text} w={l.w} e={l.e} pos={pos} /> : l.text || "♪"}</div>
      ))}
      {!b.anchor.playing && <div className="note">Paused</div>}
    </div>
  );
}

/** The current line's words, the one being sung (estimated) marked, none once the line's sung (e); plain text if the times don't match the words. */
function Words({ text, w, e, pos }: { text: string; w?: number[]; e?: number; pos: number }) {
  const words = text.split(/\s+/).filter(Boolean);
  if (!words.length) return <>♪</>;
  if (!w || w.length !== words.length) return <>{text}</>;
  let at = -1;
  if (e === undefined || pos < e) for (let i = 0; i < w.length && w[i] <= pos; i++) at = i;
  return (
    <>
      {words.map((word, i) => (
        <Fragment key={i}>
          {i > 0 && " "}
          <span className={i === at ? "word now" : "word"}>{word}</span>
        </Fragment>
      ))}
    </>
  );
}

/** A product card: its picture on the left and what it is on the right, stacked on a narrow screen. */
function Product({ b }: { b: Extract<UiBlock, { type: "product" }> }) {
  const [failed, setFailed] = useState(false);
  return (
    <div className="ui-product">
      <div className="row">
        <div className="pic">
          {failed ? <span className="missing">Image unavailable</span> : <img src={`/api/ui/image/${encodeURIComponent(b.source)}`} alt={b.alt ?? b.title} loading="lazy" onError={() => setFailed(true)} />}
        </div>
        <div className="info">
          <b className="title">{b.title}</b>
          {b.subtitle && <span className="sub">{b.subtitle}</span>}
          {b.price !== undefined && <span className="price">{b.price}</span>}
          {b.details && b.details.length > 0 && (
            <dl>
              {b.details.map((d, i) => <div key={i}><dt>{d.key}</dt><dd>{d.value}</dd></div>)}
            </dl>
          )}
          {b.note && <span className="note">{b.note}</span>}
        </div>
      </div>
    </div>
  );
}

const MESSAGE_LABEL = { draft: "Draft to", incoming: "From", sent: "Sent to" } as const;

/** A text message exactly as written: no markdown, whitespace and newlines kept. */
function Message({ b }: { b: Extract<UiBlock, { type: "message" }> }) {
  const meta = [b.via, b.at].filter(Boolean).join(" · ");
  return (
    <div className={`ui-message ${b.direction}`}>
      <div className="head">
        <span className="who">{MESSAGE_LABEL[b.direction]} {b.who}</span>
        {meta && <span className="meta">{meta}</span>}
        {b.direction === "draft" && <span className="pill">Not sent</span>}
      </div>
      <p className="body">{b.text}</p>
    </div>
  );
}

/** The test card or one of the operator's attachments, served by HQ (the login cookie authenticates it). */
function Image({ source, alt }: { source: string; alt?: string }) {
  const [failed, setFailed] = useState(false);
  return (
    <figure className="ui-image">
      {failed ? <span className="missing">Image unavailable</span> : <img src={`/api/ui/image/${encodeURIComponent(source)}`} alt={alt ?? ""} loading="lazy" onError={() => setFailed(true)} />}
      {alt && <figcaption>{alt}</figcaption>}
    </figure>
  );
}

/** A line of Markdown inside a list item or a step: links, bold, italics, code. No raw HTML, and no remote images. */
function inline(text: string): ReactNode {
  return <Markdown text={text} inline />;
}

const cell = (v: unknown) => (v === null || v === undefined ? "—" : typeof v === "boolean" ? (v ? "✓" : "✗") : typeof v === "number" ? fmtNum(v) : String(v));
const fmtNum = (n: number) => (Math.abs(n) >= 10_000 ? Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 }).format(n) : Intl.NumberFormat(undefined, { maximumFractionDigits: 2 }).format(n));

/** Copy to the clipboard; the fallback covers plain-HTTP pages, where navigator.clipboard doesn't exist. */
async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const area = document.createElement("textarea");
    area.value = text;
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    const before = document.activeElement as HTMLElement | null;
    area.focus();
    area.select();
    area.setSelectionRange(0, text.length);
    let ok = false;
    try {
      ok = document.execCommand("copy");
    } catch {
      /* reported below */
    }
    area.remove();
    before?.focus?.();
    return ok;
  }
}

export function CodeBlock({ code, language }: { code: string; language?: string }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  const timer = useRef<ReturnType<typeof setTimeout>>();
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = async () => {
    setState((await copyText(code)) ? "copied" : "failed");
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setState("idle"), 1800);
  };
  return (
    <div className="ui-code-wrap">
      <pre className="ui-code" data-lang={language}>{code}</pre>
      <button type="button" className={`ui-copy ${state}`} onClick={copy} aria-label="Copy to clipboard">
        {state === "copied" ? "Copied" : state === "failed" ? "Failed" : "Copy"}
      </button>
    </div>
  );
}

function TaskCard({ id }: { id: string }) {
  const t = useStore((s) => s.state?.tasks.find((x) => x.id === id));
  const select = useStore((s) => s.select);
  if (!t) return <div className="ui-task gone">Task {id} is gone</div>;
  return (
    <button className={`ui-task ${t.status}`} onClick={() => select({ kind: "task", id: t.id })} title="Inspect task">
      <i className={`led ${t.status}`} />
      <span className="title">{t.title}</span>
      <span className="state">{t.status.replace("_", " ")}</span>
    </button>
  );
}

function Actions({ items, channelId }: { items: Array<{ label: string; say: string }>; channelId: string }) {
  const [sent, setSent] = useState<string | null>(null);
  return (
    <div className="ui-actions">
      {items.map((a) => (
        <button
          key={a.label}
          className={`btn ${sent === a.label ? "sent" : ""}`}
          disabled={!!sent}
          onClick={() => {
            setSent(a.label);
            post("/api/garth", { text: a.say, channelId, clientId: CLIENT_ID }).catch((e) => (setSent(null), alert(e.message)));
          }}
        >
          {a.label}
        </button>
      ))}
    </div>
  );
}

// ───────── chart: one scale, ≤4 series, HUD accents in a fixed order ─────────

const SERIES = ["var(--cyan)", "var(--amber)", "var(--violet)", "var(--teal)"];
const W = 360, H = 170, PAD = { l: 36, r: 10, t: 10, b: 24 };

function niceTicks(max: number, min: number): number[] {
  const span = max - min || 1;
  const step0 = span / 4;
  const mag = 10 ** Math.floor(Math.log10(step0));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= step0)!;
  const out: number[] = [];
  for (let v = Math.floor(min / step) * step; v <= max + step * 0.001; v += step) out.push(+v.toFixed(10));
  if (out[out.length - 1] < max) out.push(out[out.length - 1] + step);
  return out;
}

function Chart({ b }: { b: Extract<UiBlock, { type: "chart" }> }) {
  const [hover, setHover] = useState<number | null>(null);
  const n = b.labels.length;
  const all = b.series.flatMap((s) => s.values.slice(0, n)).filter((v): v is number => v !== null && Number.isFinite(v));
  const ticks = niceTicks(Math.max(0, ...all), Math.min(0, ...all));
  const lo = ticks[0], hi = ticks[ticks.length - 1];
  const iw = W - PAD.l - PAD.r, ih = H - PAD.t - PAD.b;
  const y = (v: number) => PAD.t + ih - ((v - lo) / (hi - lo || 1)) * ih;
  const band = iw / n;
  const cx = (i: number) => PAD.l + band * (i + 0.5);
  const every = Math.ceil(n / 8); // label at most ~8 categories
  const groupW = Math.min(band * 0.7, 24 * b.series.length + 2 * (b.series.length - 1));
  const barW = Math.min(24, (groupW - 2 * (b.series.length - 1)) / b.series.length);
  const unit = b.unit ?? "";
  return (
    <figure className="ui-chart">
      {b.title && <figcaption>{b.title}</figcaption>}
      {b.series.length > 1 && (
        <div className="legend">
          {b.series.map((s, i) => <span key={i}><i style={{ background: SERIES[i] }} />{s.name}</span>)}
        </div>
      )}
      <svg viewBox={`0 0 ${W} ${H}`} onMouseLeave={() => setHover(null)} role="img" aria-label={b.title ?? b.series.map((s) => s.name).join(", ")}>
        {ticks.map((t) => (
          <g key={t}>
            <line x1={PAD.l} x2={W - PAD.r} y1={y(t)} y2={y(t)} className="grid" />
            <text x={PAD.l - 6} y={y(t) + 3} className="tick" textAnchor="end">{fmtNum(t)}</text>
          </g>
        ))}
        {b.labels.map((l, i) => i % every === 0 && <text key={i} x={cx(i)} y={H - 8} className="tick" textAnchor="middle">{l.length > 10 ? l.slice(0, 9) + "…" : l}</text>)}
        {hover !== null && <rect x={PAD.l + band * hover} y={PAD.t} width={band} height={ih} className="hover-band" />}
        {b.kind === "bar"
          ? b.series.map((s, si) =>
              s.values.slice(0, n).map((v, i) => {
                if (v === null) return null;
                const x = cx(i) - groupW / 2 + si * (barW + 2);
                const top = y(Math.max(v, 0)), h = Math.max(1, Math.abs(y(v) - y(0)));
                const r = Math.min(4, barW / 2, h);
                // rounded at the data end, square at the baseline
                const d = v >= 0
                  ? `M${x},${top + h}V${top + r}q0,-${r} ${r},-${r}h${barW - 2 * r}q${r},0 ${r},${r}V${top + h}Z`
                  : `M${x},${top}V${top + h - r}q0,${r} ${r},${r}h${barW - 2 * r}q${r},0 ${r},-${r}V${top}Z`;
                return <path key={`${si}-${i}`} d={d} fill={SERIES[si]} opacity={hover === null || hover === i ? 1 : 0.45} />;
              }),
            )
          : b.series.map((s, si) => {
              const pts = s.values.slice(0, n).map((v, i) => (v === null ? null : [cx(i), y(v)] as const));
              const d = pts.reduce((acc, p, i) => (p ? acc + `${acc && pts[i - 1] ? "L" : "M"}${p[0]},${p[1]}` : acc), "");
              const last = [...pts].reverse().find(Boolean);
              return (
                <g key={si}>
                  <path d={d} fill="none" stroke={SERIES[si]} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
                  {hover !== null && pts[hover] && <circle cx={pts[hover]![0]} cy={pts[hover]![1]} r={4} fill={SERIES[si]} className="ring" />}
                  {hover === null && last && <circle cx={last[0]} cy={last[1]} r={4} fill={SERIES[si]} className="ring" />}
                </g>
              );
            })}
        {b.labels.map((_, i) => <rect key={i} x={PAD.l + band * i} y={PAD.t} width={band} height={ih} fill="transparent" onMouseEnter={() => setHover(i)} />)}
      </svg>
      {hover !== null && (
        <div className="tip" style={{ left: `${(cx(hover) / W) * 100}%` }}>
          <b>{b.labels[hover]}</b>
          {b.series.map((s, i) => (
            <span key={i}>{b.series.length > 1 && <i style={{ background: SERIES[i] }} />}{b.series.length > 1 ? `${s.name} ` : ""}{s.values[hover] === null || s.values[hover] === undefined ? "—" : fmtNum(s.values[hover]!) + unit}</span>
          ))}
        </div>
      )}
    </figure>
  );
}

// ───────── html: G.A.R.T.H.'s own markup, sandboxed ─────────

/**
 * An opaque-origin frame (allow-scripts only: no access to this page, its storage or the API) whose CSP
 * blocks every network request, so the markup can't load or send anything. It reports its height so the
 * panel fits it.
 */
const FRAME_CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:";
const FRAME_VARS = ["--text", "--muted", "--line", "--line-strong", "--cyan", "--teal", "--amber", "--red", "--violet", "--mono", "--display"];

function Frame({ html, height }: { html: string; height?: number }) {
  const ref = useRef<HTMLIFrameElement>(null);
  const [h, setH] = useState(height ?? 160);
  const doc = useMemo(() => {
    const css = getComputedStyle(document.documentElement);
    const vars = FRAME_VARS.map((v) => `${v}:${css.getPropertyValue(v).trim()}`).join(";");
    return `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="${FRAME_CSP}"><meta charset="utf-8">` +
      `<style>:root{${vars};color-scheme:dark}html,body{margin:0;background:transparent;color:var(--text);font:13px/1.5 system-ui,sans-serif}*{box-sizing:border-box}</style>` +
      `<script>new ResizeObserver(()=>parent.postMessage({hqFrameHeight:document.documentElement.scrollHeight},"*")).observe(document.documentElement)</script>` +
      `</head><body>${html}</body></html>`;
  }, [html]);
  useEffect(() => {
    if (height) return;
    const onMsg = (e: MessageEvent) => {
      if (e.source !== ref.current?.contentWindow) return;
      const v = Number((e.data as { hqFrameHeight?: number })?.hqFrameHeight);
      if (v > 0) setH(Math.min(800, Math.ceil(v)));
    };
    window.addEventListener("message", onMsg);
    return () => window.removeEventListener("message", onMsg);
  }, [height]);
  return <iframe ref={ref} className="ui-frame" sandbox="allow-scripts" srcDoc={doc} style={{ height: height ?? h }} title="G.A.R.T.H. panel" />;
}
