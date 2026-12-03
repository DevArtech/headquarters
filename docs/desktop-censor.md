# Censoring a session's screen (prototype)

Sensitive browser fields are blacked out of what leaves a Windows session VM, and the host can fill a field without the pilot holding
the value. The credential store and the phone's approval stand on this: see [credentials.md](credentials.md).

## Pieces

| File | Part |
|---|---|
| `apps/hq/src/censor-setup.ps1` | Over PowerShell Direct: sets this session's Edge policies and starts Edge with a DevTools port on the guest's loopback |
| `apps/hq/src/censor-relay.ps1` | Carries DevTools messages between stdio and that port over PowerShell Direct, so no network path opens |
| `apps/hq/src/censor-finder.ts` | Finds the fields in every frame, works out screen pixels, does the first-layer switch and the fill |
| `apps/hq/src/censor-daemon.ts` | One process per session: the three above, serving a Unix socket in `~/.hq-censor` (0700) |
| `apps/hq/src/censor-client.ts` | The socket's client, and the pilot's screenshot gate. Knows nothing of the operator's toggle |
| `apps/hq/src/pilot-frames.ps1` | The pilot's frames: held raw, blacked out, then encoded. It has no command for an unmasked frame |
| `apps/hq/src/desktop-censor.ts`, `desktop-view.ts`, `desktop-capture.ps1` | The operator's live view and its toggle |

## Using it

```bash
# Once the VM exists. Closes any Edge running there, so it never starts by itself. Keep it running for the session's life.
pnpm -C apps/hq exec tsx src/censor-daemon.ts --session x --url https://example.com/
# When the session has been removed
pnpm -C apps/hq exec tsx src/censor-daemon.ts --session x --forget
```

`--no-switch` leaves field types alone, for a site that breaks under the switch; the rectangles don't depend on it. `--no-lockdown` leaves
out the session's shell, File Explorer and download limits ([credentials.md](credentials.md#the-guest-limit)), for a session that needs them
and holds no card. Setup restarts the guest's Explorer, and removes Terminal, the Store and winget from that session.

The pilot's server, `~/cua-win/mcp.mjs`, refuses every screenshot for a session with no daemon.

## What the capture does

| | Toggle on | Toggle off |
|---|---|---|
| Rectangles fresh | Blacked out | Shown |
| Stale or finder down, a sensitive field seen | No frames, and the window says why | Shown |
| No finder, nothing seen | Shown, and the window says nothing can be censored | Shown |

| | Pilot |
|---|---|
| Rectangles fresh | Blacked out |
| Anything else, seen or not | No frame, and a plain reason |

A sample older than 1.5 s counts as stale. A frame waits for two more samples, so the second began after it was taken, and every place
a field was in the last three samples is covered. A field moving more than 4 px between samples blacks out the page's whole area.

## Routes

All need the signed-in page's cookie, and refuse a bearer token, the car's credential and a frame.

- `GET`, `POST /api/canvas/desktop/:session/censor`: the toggle, `{ on: boolean }`
- `GET /api/canvas/desktop/:session/fields`: found fields, without values
- `POST /api/canvas/desktop/:session/fill`: `{ field: { id } | { name, origin? }, value }`. Replies how the field compares, never what it holds

## Proof

`apps/hq/test/censor.test.ts` uses fakes. `apps/hq/test/browser/censor-live.ts` runs against a real session and never the live HQ.

## Known limits

The pilot holds a guest admin's console, so a shell in the guest reaches the port and everything in the browser: the lockdown makes a
shell harder to get, and credentials.md says what remains. Values shown as text on a page, and in windows other than Edge, aren't caught.
