import { Component, type ReactNode } from "react";

declare global {
  interface Window {
    /** public/boot-guard.js: the panel and retries for a UI that can't run. */
    __hqBoot?: { mounted(): void; crashed(): void };
  }
}

/** A render error would otherwise unmount the whole UI. The boot guard takes over: it says so, reloads and offers a way to reach G.A.R.T.H. */
export class ErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: unknown) {
    console.error("[hq] the UI crashed", error);
    window.__hqBoot?.crashed();
  }

  componentDidMount() {
    if (!this.state.failed) window.__hqBoot?.mounted();
  }

  render() {
    return this.state.failed ? null : this.props.children;
  }
}
