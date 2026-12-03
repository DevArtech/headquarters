// See-through windows on a Coworking Canvas (docs/canvas.md): the windows' frames are a fixed 25% opaque while the camera is on, so the
// live picture and the operator's hands show through them. There is no slider or stored preference. Pure, so apps/hq/test/window-opacity.test.ts runs it.

/** Percent. About a quarter: the windows are there, and the hands behind them are clear. */
export const WINDOW_OPACITY_DEFAULT = 25;

/** The CSS variable the see-through rules read (styles.css `.canvas-layer.see-through`): 0 to 1. */
export function windowOpacityVar(percent: number = WINDOW_OPACITY_DEFAULT): string {
  return (Math.round(Math.min(100, Math.max(0, percent))) / 100).toFixed(2);
}
