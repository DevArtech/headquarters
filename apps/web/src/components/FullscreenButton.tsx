import { useEffect, useState } from "react";

/** Fullscreen on and off, beside the settings gear. Hidden where the browser can't do it, and in the installed app,
 *  which already fills the screen. */
export function FullscreenButton() {
  const [on, setOn] = useState(() => !!document.fullscreenElement);
  useEffect(() => {
    const sync = () => setOn(!!document.fullscreenElement);
    document.addEventListener("fullscreenchange", sync);
    return () => document.removeEventListener("fullscreenchange", sync);
  }, []);
  const installed = matchMedia("(display-mode: standalone), (display-mode: fullscreen)").matches;
  if (!document.fullscreenEnabled || installed) return null;
  const toggle = () => void (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen()).catch(() => {});
  return (
    <button className={`fullscreen-toggle ${on ? "on" : ""}`} title={on ? "Exit full screen" : "Full screen"} aria-label={on ? "Exit full screen" : "Full screen"} onClick={toggle}>
      <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
        <path fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"
          d={on ? "M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5" : "M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"} />
      </svg>
    </button>
  );
}
