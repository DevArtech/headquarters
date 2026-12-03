import { create } from "zustand";

/** The 3D graph preview: off unless this browser has turned it on (Settings → Display). */
export const GRAPH_3D_KEY = "garth.graph3d";

export function saved3d(storage: Pick<Storage, "getItem"> | undefined = typeof localStorage === "undefined" ? undefined : localStorage): boolean {
  try {
    return storage?.getItem(GRAPH_3D_KEY) === "on";
  } catch {
    return false; // private mode
  }
}

export const useGraphMode = create<{ on3d: boolean; set3d(on: boolean): void }>((set) => ({
  on3d: saved3d(),
  set3d: (on) => {
    try {
      localStorage.setItem(GRAPH_3D_KEY, on ? "on" : "off");
    } catch {
      /* private mode: still switches for this page */
    }
    set({ on3d: on });
  },
}));
