import { useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { PILOT_STEPS_SHOWN, pilotCheckText, pilotEndFacts, pilotProse, pilotTime, type PilotBlock, type PilotStep } from "../pilot-log";

/**
 * What a pilot's log looks like. Everything it shows came from the pilot, which reads whatever is on a screen, so all of it is React text
 * children: no markup, no links, nothing that opens. Nothing here is on the canvas's store, so the tests can render it.
 */

const stop = (e: ReactPointerEvent) => e.stopPropagation();

const LABELS = { said: "PILOT", thinking: "THINKING", note: "NOTE", steps: "STEPS", start: "GOAL" } as const;
const RESULTS = { refused: "REFUSED", ok: "OK", waiting: "APPROVAL" } as const;
const OUTCOMES = { success: "Finished", error: "Failed", stopped: "Stopped" } as const;

function Row({ at, label, tone, children }: { at: number; label: string; tone: string; children: ReactNode }) {
  return (
    <article className={`pilotlog-row ${tone}`}>
      <div className="pilotlog-meta">
        <time>{pilotTime(at)}</time>
        <span className="pilotlog-label">{label}</span>
      </div>
      <div className="pilotlog-text">{children}</div>
    </article>
  );
}

const stepText = (s: PilotStep) => (s.times > 1 ? `${s.text} ×${s.times}` : s.text);

function Steps({ block }: { block: Extract<PilotBlock, { type: "steps" }> }) {
  const [all, setAll] = useState(false);
  const hidden = all ? 0 : Math.max(0, block.steps.length - PILOT_STEPS_SHOWN);
  return (
    <Row at={block.at} label={LABELS.steps} tone="steps">
      {hidden > 0 && <button className="pilotlog-more" onPointerDown={stop} onClick={() => setAll(true)}>Show {hidden} earlier {hidden === 1 ? "step" : "steps"}</button>}
      <ul>
        {block.steps.slice(hidden).map((s, i) => <li key={i}>{stepText(s)}</li>)}
      </ul>
      {block.screenshots > 0 && <p className="pilotlog-shots">{block.screenshots === 1 ? "1 screenshot" : `${block.screenshots} screenshots`}</p>}
    </Row>
  );
}

function Block({ block }: { block: PilotBlock }) {
  switch (block.type) {
    case "start": return <Row at={block.at} label={LABELS.start} tone="start"><p>{block.goal}</p></Row>;
    case "said": return <Row at={block.at} label={LABELS.said} tone="said"><p>{pilotProse(block.text)}</p></Row>;
    case "thinking": return <Row at={block.at} label={LABELS.thinking} tone="thinking"><p>{block.text}</p></Row>;
    case "note": return <Row at={block.at} label={LABELS.note} tone="note"><p>{block.text}</p></Row>;
    case "steps": return <Steps block={block} />;
    case "result": return <Row at={block.at} label={RESULTS[block.tone]} tone={`result ${block.tone} ${block.open ? "open" : ""}`}><p>{block.text}</p></Row>;
    case "check": return <Row at={block.at} label="HUMAN CHECK" tone={`result check ${block.state} ${block.open ? "open" : ""}`}><p>{pilotCheckText(block)}</p></Row>;
    case "end": {
      const facts = pilotEndFacts(block);
      return (
        <section className={`pilotlog-report ${block.outcome}`} aria-label="Final report">
          <div className="pilotlog-report-head">
            <strong>{OUTCOMES[block.outcome]}</strong>
            <time>{pilotTime(block.at)}</time>
          </div>
          <p>{pilotProse(block.report) || "The pilot gave no report."}</p>
          {facts.length > 0 && <footer>{facts.join(" · ")}</footer>}
        </section>
      );
    }
  }
}

export function PilotLogView({ blocks, over, noReport, empty }: { blocks: PilotBlock[]; over: boolean; noReport: boolean; empty: boolean }) {
  return (
    <>
      {empty && !over && <p className="canvas-note">Waiting for the pilot...</p>}
      {blocks.map((b) => <Block key={b.key} block={b} />)}
      {over && <p className="pilotlog-ended">Session ended{noReport ? ". The pilot stopped without a final report." : ""}</p>}
    </>
  );
}
