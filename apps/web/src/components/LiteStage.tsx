import { useEffect, useState } from "react";
import { Orb } from "./Orb";
import { useGarthOrbState } from "./garth-orb-state";

/** The orb's size in lite mode: a large share of the screen's height (the uConsole is 1280x720), resized with the window. */
const liteOrbSize = () => Math.round(Math.max(200, Math.min(innerWidth * 0.8, innerHeight * 0.62)));

/** Lite mode's stand-in for the graph: G.A.R.T.H.'s orb alone, centred and large, with no graph behind it (see lite.ts). */
export function LiteStage() {
  const state = useGarthOrbState();
  const [size, setSize] = useState(liteOrbSize);
  useEffect(() => {
    let t = 0;
    const on = () => (clearTimeout(t), (t = window.setTimeout(() => setSize(liteOrbSize()), 200)));
    addEventListener("resize", on);
    return () => (clearTimeout(t), removeEventListener("resize", on));
  }, []);
  return (
    <div className="graph lite-stage">
      <div className="lite-orb">
        <Orb state={state} size={size} />
        <b>G.A.R.T.H.</b>
      </div>
    </div>
  );
}
