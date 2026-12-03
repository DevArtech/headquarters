import { activeChannelOf, useStore } from "../store";

/** The orb's state, as the flat graph's hub works it out (graph/nodes.tsx HqNodeView). */
export function useGarthOrbState() {
  const voice = useStore((s) => s.voiceSpeaking);
  const chState = useStore((s) => activeChannelOf(s)?.state ?? "idle");
  const pending = useStore((s) => s.state?.notifications.some((n) => n.decision && !n.decision.answer) ?? false);
  const connected = useStore((s) => s.connected);
  const offline = useStore((s) => s.offline);
  const base = pending ? "alert" : chState;
  return offline ? "offline" : !connected ? "idle" : voice && base !== "alert" ? "speaking" : base;
}
