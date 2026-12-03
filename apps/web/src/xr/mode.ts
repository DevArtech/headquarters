import { create } from "zustand";
import { isQuality, type Quality } from "./place";

/** VR / mixed reality (experimental): off unless this browser has turned it on (Settings → Display). */
export const XR_KEY = "garth.xr";
export const XR_QUALITY_KEY = "garth.xr.quality";

const read = (key: string) => {
  try {
    return typeof localStorage === "undefined" ? null : localStorage.getItem(key);
  } catch {
    return null; // private mode
  }
};
const write = (key: string, value: string) => {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* private mode: still switches for this page */
  }
};

export const useXrMode = create<{ on: boolean; quality: Quality; setOn(on: boolean): void; setQuality(q: Quality): void }>((set) => ({
  on: read(XR_KEY) === "on",
  quality: (() => {
    const q = read(XR_QUALITY_KEY);
    return isQuality(q) ? q : "medium";
  })(),
  setOn: (on) => (write(XR_KEY, on ? "on" : "off"), set({ on })),
  setQuality: (quality) => (write(XR_QUALITY_KEY, quality), set({ quality })),
}));
