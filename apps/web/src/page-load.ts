/**
 * Why this page just loaded, kept for working out reloads on return to the app. Chrome says whether it discarded the page
 * in the background, which no code here can prevent, as opposed to a reload something asked for. Appended to data/diag.jsonl.
 */
export function reportPageLoad() {
  const nav = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
  const report = {
    kind: "page-load",
    at: new Date().toISOString(),
    type: nav?.type,
    discarded: (document as Document & { wasDiscarded?: boolean }).wasDiscarded === true,
    visible: document.visibilityState === "visible",
    standalone: matchMedia("(display-mode: standalone)").matches,
    android: /Android/.test(navigator.userAgent),
    path: location.pathname,
    params: [...new URLSearchParams(location.search).keys()],
  };
  void fetch("/api/diag", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(report) }).catch(() => {});
}

/** One line about a share arriving: what came, and where it stopped. No content, only sizes and kinds. */
export function reportShare(stage: string, detail: Record<string, unknown> = {}) {
  void fetch("/api/diag", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ kind: "share", at: new Date().toISOString(), stage, ...detail }) }).catch(() => {});
}
