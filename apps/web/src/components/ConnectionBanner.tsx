import { useStore } from "../store";

/** HQ can't be reached: say so, rather than leave a UI that looks live but does nothing. */
export function ConnectionBanner() {
  const offline = useStore((s) => s.offline);
  if (!offline) return null;
  return (
    <div className="conn-banner" role="status">
      <i className="led offline" />
      Reconnecting to Headquarters. Anything you send now goes when it's back.
    </div>
  );
}
