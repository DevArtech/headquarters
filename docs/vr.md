# HQ in VR / mixed reality (Quest 3S), stage 1

This is an experimental WebXR view of Headquarters. It runs in the Quest's own browser with nothing to install. It stays off unless you turn it on in Settings, and with it off nothing on the page changes.

## Open it on the Quest

1. The Quest has to be on the tailnet: sign in to Tailscale on the headset. WebXR only runs in a secure context, so plain `http://<ip>:4800` will not offer VR. Use the tailnet HTTPS address:

   **https://hq-machine.tailnet-example.ts.net**

   That is the PC (the Windows machine kept its old tailnet name). `tailscale serve` there proxies it to HQ on port 4800, so web changes hot-reload as they do on the phone.
2. Open it in **Meta Quest Browser** and sign in once with `/login` (or `/login?token=<HQ_TOKEN>`), as on the phone.
3. Open the gear, go to **Display**, and tick **VR / mixed reality (experimental)**. The setting is kept per browser.
4. Three buttons appear left of the gear:
   - **Allow mic**: tap it once, so the mic prompt shows up on the page rather than inside the headset. It is only shown until the mic is allowed.
   - **Enter VR**: starts mixed reality (passthrough, `immersive-ar`). If passthrough isn't available it falls back to plain VR (`immersive-vr`).
   - **⋯**: quality (Low, Medium or High) and which mode this browser supports.
5. To leave, press the Meta button and choose to exit, or take the headset off. The page comes back as it was.

## In the headset

G.A.R.T.H.'s orb floats about 1.5 m in front of you at eye height. The task graph sits around it (same layout and colours as the 3D graph), scaled so most of it fits within about 0.9 m of the orb.

| Do this | With controllers | With hands |
|---|---|---|
| Point at a node | The ray from the controller. A dot marks what it's on | The pinch ray from your hand |
| Focus it: a card with title, status and a line of its result | Quick trigger press | Quick pinch |
| Clear the focus | Quick press on empty space | Quick pinch on empty space |
| Talk to G.A.R.T.H. | Hold the trigger (about half a second), or hold A/X. Let go to send | Pinch and hold, let go to send |
| Move and turn the graph | Hold grip and move or turn your hand | Not in stage 1 |
| Resize the graph | Hold both grips, then pull apart or push together | Not in stage 1 |

Talking uses the page's own mic and HQ's speech-to-text, the same path as the mic button. The ray turns green while you're talking. G.A.R.T.H. replies aloud through the usual TTS. A small panel under the orb shows what you said, the reply as it arrives, and the frame rate and frame time. The newest panel G.A.R.T.H. has put up (`show_ui`) appears to the right of the orb as a board with its title and first few lines.

## Quality knob

| | Low | Medium (default) | High |
|---|---|---|---|
| Run memory specks | hidden | shown | shown |
| Nodes drifting | off | on | on |
| Framebuffer scale | 0.7 | 0.85 | 1.0 |
| Target refresh | 72 Hz | 72 Hz | 90 Hz |

Framebuffer size and refresh rate take effect the next time you enter. If the fps shown under the orb drops below the target, choose Low.

## What's tested and what's rough

Tested without a headset:
- Unit tests for the scaling, placement, picking, grip-drag maths, the press-or-hold logic and the card text (`apps/hq/test/xr.test.ts`).
- A headless smoke test in Edge with Meta's Immersive Web Emulator standing in for a Quest 3 (`apps/hq/test/browser/xr.ts`). It covers: toggle off shows nothing; toggle on shows Enter VR; a real click enters `immersive-ar`; the orb lands 1.5 m in front; a controller ray picks a task and shows its card; holding the trigger talks; a grip drags the graph; leaving returns to the page with no errors.
- The existing 3D graph browser test still passes.

**Not yet tried on the real Quest 3S.** Things that may be rough:
- **Performance** is unmeasured on the headset. Headless numbers mean nothing. Watch the fps line under the orb.
- **Passthrough look.** The orb's glow is additive, which may look washed out over a bright room. The graph nodes are plain opaque beads, a simpler look than the page.
- **Text size and placement** of the cards were set by calculation, not by eye.
- **Mic inside the headset.** If the browser still asks for the mic in the headset, or asks every time, allow it once on the page with **Allow mic**.
- **Hand tracking** can point, pick and talk, but can't grab. Pinch-hold means talk, so a slow pinch to pick may start the mic instead.
- **The orb's dust** is sized for the page's camera and scaled to fit; it may look too coarse or too fine.
- No labels until you pick something, matching the 3D graph's no-text rule.
- **Panels** show as text only: tables become a few rows, and charts, images and html panels become a one-line note.
- When the session starts, the controller models download from the WebXR input-profiles CDN. Without internet you get the rays only.
- **Tailscale on the Quest** hasn't been tried. If it won't install, HQ's HTTPS name won't resolve from the headset.

## Next stages

1. **Full panels in VR.** Render each `show_ui` panel's blocks into a canvas texture at panel size, using the same catalog the page uses (headings, text, stats, kv, lists, steps, tables, bar and line charts, progress, code). Make it scrollable with the thumbstick, and make `actions` buttons pickable with the ray so they send their `say`. Html panels stay "open on the page", since a sandboxed iframe can't be drawn into WebGL. A later option is WebXR Layers (`XRQuadLayer`) for sharper text.
2. **Spatial anchors.** Use the `anchors` feature (Quest Browser supports persistent anchors) to remember where you put the graph and how big you made it, so it returns to the same spot in the room on the next entry. Keep the fallback of 1.5 m in front.
3. **More input.** Grab with hands (a fist or a two-hand pinch), thumbstick to scale or spin, a ray on a card to open its run memory, and haptics on pick.
4. **Detail.** Bring back the page's glow, pulses and halos where the frame rate allows, and add labels for a focused cloud.
5. **A native Quest app**, only if the browser can't keep up: if the frame rate or always-on mic needs it, or for anchors across sessions without the browser. WebXR should cover stage 1 to 3.

## Code

- `apps/web/src/xr/place.ts`: the pure maths and text, unit-tested.
- `apps/web/src/xr/xr-scene.ts`: the three.js scene, controllers, hands and cards.
- `apps/web/src/xr/XrEntry.tsx`: the buttons, plus the link between the page's live state (layout, status, voice, panels) and the scene.
- `apps/web/src/xr/mode.ts`: the toggle (`localStorage` `garth.xr`, quality in `garth.xr.quality`).
- No HQ server changes and no new dependencies. Three.js's own `XRControllerModelFactory` and `XRHandModelFactory` are used.
