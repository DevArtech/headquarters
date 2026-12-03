/**
 * Lite mode: for weak GPUs (the operator's uConsole: a CM4's V3D was 94% busy and the page ran at 5-14 fps). Per browser
 * only, and off unless asked for: open the page once with `?lite=on` (`?lite=off` undoes it); it's kept in localStorage.
 * When on, the graph isn't drawn at all (a lone orb stands in its place), the orb runs at ~20 fps, and the full-screen
 * effects (grain, scanlines, vignette, backdrop blur, clipped corners) are off. Every other browser sees no change.
 */
const KEY = "hq-lite";

function read(): boolean {
  try {
    const p = new URLSearchParams(location.search).get("lite");
    if (p === "on" || p === "1") localStorage.setItem(KEY, "1");
    if (p === "off" || p === "0") localStorage.removeItem(KEY);
    return localStorage.getItem(KEY) === "1";
  } catch {
    return false;
  }
}

export const LITE = read();
if (LITE) document.documentElement.classList.add("lite");
