import { Channels } from "./components/Channels";
import { Command } from "./components/Command";
import { Inspector } from "./components/Inspector";
import { SettingsPanel } from "./components/Settings";
import { Surfaces } from "./components/Surfaces";
import { useEffect, useState } from "react";
import { Graph } from "./graph/Graph";
import { useStore } from "./store";

export function App() {
  const { selected, select } = useStore();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const inspecting = !!selected && selected.kind !== "hq";
  const showSettings = settingsOpen && !inspecting; // a selected node's inspector takes the panel
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setSettingsOpen(false);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  return (
    <div className="stage">
      <Graph />
      <Channels />
      {!inspecting && (
      <button
        className={`gear ${showSettings ? "on" : ""}`}
        title={showSettings ? "Close settings (Esc)" : "Settings"}
        aria-label={showSettings ? "Close settings" : "Settings"}
        onClick={() => setSettingsOpen((o) => !o)}
      >
        <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
          <path
            fill="currentColor"
            d="M19.4 13a7.6 7.6 0 0 0 0-2l2-1.6-2-3.4-2.4 1a7.4 7.4 0 0 0-1.7-1L15 3.5h-4l-.4 2.5a7.4 7.4 0 0 0-1.7 1l-2.4-1-2 3.4L6.6 11a7.6 7.6 0 0 0 0 2l-2 1.6 2 3.4 2.4-1a7.4 7.4 0 0 0 1.7 1l.4 2.5h4l.4-2.5a7.4 7.4 0 0 0 1.7-1l2.4 1 2-3.4zM13 15.5a3.5 3.5 0 1 1 0-7 3.5 3.5 0 0 1 0 7z"
            transform="translate(-1 0)"
          />
        </svg>
      </button>
      )}
      <Surfaces />
      <Command />
      {showSettings && (
        <aside className="drawer">
          <SettingsPanel />
        </aside>
      )}
      {selected && selected.kind !== "hq" && (
        <aside className="drawer">
          <button className="close" onClick={() => select(null)} aria-label="Close">×</button>
          <Inspector />
        </aside>
      )}
      <div className="grain" />
    </div>
  );
}
