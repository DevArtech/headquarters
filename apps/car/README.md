# G.A.R.T.H. car panel

A native Android Auto app, built with the Car App Library in the IoT category: one Talk button and a still orb that changes with state, because Android Auto forbids animation while driving. Tap Talk, speak, and the reply plays through the car in G.A.R.T.H.'s voice. Your music pauses for the turn. Nothing on the car screen needs reading.

This is a standalone Gradle project. It has no `package.json`, so the pnpm workspace ignores it. HQ's side is `apps/hq/src/car.ts`.

| Module | What |
|---|---|
| `core` | State machine, turn controller, end-of-speech rules, PCM and WAV handling, and the trip to Headquarters. Plain Kotlin; tests need no Android SDK. |
| `app` | The car app (`TalkScreen`, the car mic, audio focus, cues, playback), HQ over HTTPS, the phone's pairing screen and the Keystore-backed credential. |
| `orbgen` | Draws the orb PNGs. Only needed if you change the look. |

## On the phone: Headquarters in one app

The launcher icon opens Headquarters' web app in a Trusted Web Activity (`GarthWebActivity`, Android Browser Helper), in Chrome, so it can replace the Chrome-installed copy. It uses Chrome's login cookie and service worker. It also starts `CarLinkService` and asks once for notifications, as the pairing screen does. **Long-press the icon and choose Pair car** for the pairing screen; a pairing link still opens it directly.

To drop the address bar, Chrome checks `/.well-known/assetlinks.json` from the phone, which needs Tailscale on for the first check. Set `HQ_ANDROID_FINGERPRINTS` on HQ to the **app signing** certificate's SHA-256 from **Play Console → Test and release → App integrity** (Play re-signs builds) and, for a build you signed yourself, the upload certificate's. If it fails, the app still works, as a Custom Tab with an address bar. If HQ's name changes, set `hqHost` in `~/.gradle/gradle.properties` (or pass `-PhqHost=...`) and rebuild; the default in `app/build.gradle.kts` is only a placeholder.

**None of this has been tried on a phone.**

Talk does one thing: tapped while listening it ends your turn, tapped anywhere else it starts listening and cuts off whatever was happening, including a reply.

## How a turn goes

1. Talk takes exclusive audio focus, which pauses music, and plays one beep. Focus is held only while you're recorded and while G.A.R.T.H. talks: see [Audio focus](#audio-focus). The car's mic opens once the beep is over, so it can't hear the beep as your first word.
2. Recording ends by the browser's rules (`apps/web/src/stt.ts`), tightened for the car: 1.3 s of quiet after speech ends it, 10 s with no speech gives up, 110 s is the limit. Sound is judged over 43 ms windows, not per buffer. A window is loud if, after a 200 Hz high-pass that drops road rumble, its RMS is over 0.012 and over 2.5 times a noise floor that falls fast in any lull and rises slowly, so steady loud road noise stops counting after a few seconds. Loud only counts as speech once 4 of the last 8 windows (about 170 ms within 340 ms) were loud. A turn signal's tick, a seatbelt chime's tick or a door click lasts a window or two, so it's ignored and doesn't hold the turn open; a short "yes" still counts. Only the decision waits: the recording keeps everything from the start. Two beeps mark the end. `mic closed` in the trace gives the threshold it ended at and how many short bursts were ignored, and `mic:` lines give the level and floor each second.
3. The audio goes to `POST /api/stt` as 16 kHz mono float32 PCM. The words go to `POST /api/garth` with a `messageId`, so a resend after a dropped connection is no second turn.
4. `GET /api/car/replies?turn=<messageId>` streams that turn's sentences and state, and only that turn's. A dropped stream picks up where it left off. Each sentence becomes Kokoro audio through `POST /api/tts`.
5. Focus goes back when the recording ends, so music plays while the words are transcribed and G.A.R.T.H. works. It's asked for again just before the first sentence plays, and goes back when the reply ends.

### Audio focus

The music pauses only while you're speaking or G.A.R.T.H. is, and to play on while it thinks or runs something between sentences. `VoiceController` holds focus for:

| Phase | Focus | Trace line |
|---|---|---|
| Recording, from Talk until the mic closes (and the stop cue, if one plays) | `AUDIOFOCUS_GAIN_TRANSIENT_EXCLUSIVE` | `focus requested for recording (recording): granted` |
| Transcribing and thinking | None | `focus released after recording` |
| Each sentence of a reply, a `car_say` announcement, spoken error words | `AUDIOFOCUS_GAIN_TRANSIENT` | `focus requested for reply (speech): granted`, `… for announcement`, `… for error words` |
| A gap between sentences, while the next is ready within 1.2 s | Kept | `focus kept for next sentence` |
| A gap longer than 1.2 s | None, asked for again just before the next sentence | `focus released in a gap between sentences`, then `focus requested for next sentence (speech): granted` |
| From a reply ending on a question to the follow-up mic | Kept for the 0.3 s, then switched to the recording's exclusive focus as the mic opens. The new request is made before the old is let go, so the music doesn't come back in between | `focus switched for recording (recording): granted` |
| Talk during a reply or an announcement | Switched to the recording's exclusive focus the same way | `focus switched for recording (recording): granted` |
| A lend (`LOSS_TRANSIENT`) while the stop cue plays out, after the mic has closed | Let go at once, so it isn't held through thinking; when any lend ends, the phase is checked again and focus goes if it's not one that should hold it | `focus released as the audio was lent after recording` |

A gap starts only once the speaker has actually played what was written, by the track's own count of frames played (`StreamedReply.nextOrGap`), so a sentence that arrives while the last is still playing leaves none. Time paused by the reverse camera doesn't count: held speech is still to be heard, so no gap is reported, and the 1.2 s grace can't start, until it has played. A count that stops moving for 2 s while not paused means a stuck track: it's silenced, emptied and thrown away before the gap is reported, so nothing it held can play later over the music without the focus; the next sentence gets a new track once the focus is back. The 90 s wait for the next sentence doesn't count time paused either, so the camera coming up in a gap still gets the full 2 minutes to go again. Only after a gap that actually let the focus go, and asked for it again, does 0.3 s of silence lead the next sentence in, so the music has paused before the first word. A sentence within the 1.2 s grace follows straight on, with no added break. (A new track, such as after the phone's voice or a dropped track, always starts with the 0.3 s that opens the car's audio route.) The phone's voice tags each utterance with its owner, a reply's playback or the error words: words for a reply that has been stopped, by Talk say, are dropped before they start, and stopping one owner's words never cuts off another's. If the reply is refused focus (a phone call, say), it waits and asks again each second, for up to 2 minutes, rather than being dropped.

Releasing the focus ourselves can't be mistaken for losing it. Android doesn't tell a request it was abandoned, and both `AndroidAudioFocus` and the controller ignore anything a request says once it's been let go of. So Spotify resuming in a gap is just Spotify playing; it isn't `LOSS`, and the rest of the reply still plays, asking for focus again, which pauses Spotify again. Music you start yourself in a gap is paused the same way by the next sentence; Talk still stops the reply.

The kinds chosen, and what Spotify does with them:

- `GAIN_TRANSIENT_EXCLUSIVE` for recording: what the car microphone guide asks for, and it keeps notification sounds out of the mic (documented, Android). Other apps get `LOSS_TRANSIENT`. Spotify pausing under it, and resuming when it's let go of, is what the car has done until now (seen in the car).
- `GAIN_TRANSIENT` for speech: other apps get `LOSS_TRANSIENT` and are expected to pause, then resume on `GAIN` (documented, Android). Spotify pausing and resuming under it is **untested**; it's the same loss code Spotify already pauses for.
- `GAIN_TRANSIENT_MAY_DUCK` was not chosen: other apps get `LOSS_TRANSIENT_CAN_DUCK`, and from Android 8 the system lowers their volume itself rather than pausing them, unless the app asked to pause instead (documented, Android). Whether Spotify asks is **untested**. Either way music would play under the voice, which isn't what was asked for.
- How the car's head unit treats each kind over Android Auto isn't documented by Google, and the switch from exclusive to plain transient for speech is **untested in the car**. To go back, change `FocusUse.SPEECH` in `AndroidAudioFocus` to `AUDIOFOCUS_GAIN_TRANSIENT_EXCLUSIVE`.

The reverse camera's `LOSS_TRANSIENT` still holds a reply and resumes it for up to 2 minutes. If it comes within the 1.2 s grace of a gap, the focus is kept until it comes back, so the reply can resume. If the camera comes while the focus is already let go, nothing is heard, and the next sentence asks for it again. Unit tests: `FocusPhasesTest`, `StreamedReplyGapTest`, `PlaybackTest`.

Every sound the app makes, checked for three things: it never plays without focus, a stall can't hold focus for good, and a lend (`LOSS_TRANSIENT`) holds it:

| Sound | Needs focus granted | A stall | A lend |
|---|---|---|---|
| Reply sentences (Kokoro, `AudioTrack`) | Asked for before the first, and again after a long gap | A track taking nothing for 3 s while not held fails the clip; it's dropped, and the turn ends with focus let go. A track stuck with audio queued is dropped before a gap | Paused, and resumed when it's back, for up to 2 minutes |
| A sentence in the phone's voice, when Kokoro couldn't make it | As for reply sentences | Ends within 2 s plus 150 ms a character; the engine is stopped at the limit, so it can't talk on after focus goes | Stopped at once, and said again, whole, when focus is back, within the same 2 minutes |
| `car_say` announcements, either voice | Played only if granted; refused, tried 3 times, then shown on the car | As for reply sentences | Taken as lost: stopped, and said again from the start about 10 s later |
| Error words (phone voice) | Said only if granted; refused, only the amber orb shows | The engine is stopped at its limit | Stopped and not said again (they're short); the orb clears as usual |
| Start and stop beeps | None play: the car uses `SilentToneCues` | — | — |

### When the panel is hidden

The backup camera, or switching to another app, only stops the session. A turn under way carries on and its reply is still spoken, as an announcement is. If you're still speaking, the mic stays open and the recording ends the usual way: 1.3 s of quiet after speech, or Talk once the panel is back. The session being destroyed does end the turn, because a reply kept going then would come out of the phone. HQ finishes the turn either way.

A hidden mic can't stay open for good. The recording stops at 110 s of audio, and at 115 s by the clock if the mic stops delivering. Google doesn't say what the car's mic does while the panel is hidden, so each way it could stop has its own outcome, and all of them send what was heard:

| What the mic does while hidden | What happens | Trace line |
|---|---|---|
| The read ends | Sent at once | `the host ended the mic` |
| The read throws | Sent at once, or "The car's microphone isn't working" if no audio ever came | `mic read failed` |
| Delivers nothing, or the read blocks | Sent within 5 to 10 s, and a stuck read is closed 2 s later | `mic delivered nothing` |
| Delivers only zeros | Sent after 5 s of them. Zeros are never speech, and while hidden they don't count towards the 1.3 s pause, so a brief cut at the shift can't end your sentence | `silenced true` in `mic closed` |
| Delivers low noise rather than zeros | Can't be told from you pausing, so it ends after 1.3 s, which looks like the old cut-off | `mic while hidden` levels drop under 0.012 |

If nothing was heard as speech, there's nothing to send, and you hear "I didn't hear anything". A car that gates its quiet mic to exact zeros would wait 5 s rather than 1.3 s to end a turn while hidden. With the panel showing, zeros count as ordinary quiet.

If Android lends the audio to something else (`LOSS_TRANSIENT`), a recording carries on, and a reply holds where it is and carries on when focus returns, for up to 2 minutes. If focus is taken for good (`LOSS`) while it's held, such as by music you asked for, a reply stops as before, and a recording stops and isn't sent, showing the amber orb. While thinking, and in a long gap, no focus is held, so neither can happen then.

Google's docs don't mention reverse. They don't say what the host does to the session, to audio or to the car's mic while the camera is up, and an app can't detect audio muted by the car. **The mic staying open in reverse hasn't been tried in the car.** The trace in `data/car-trace.jsonl` on HQ has `session stopped`, `session destroyed`, `focus change` and the mic lines above, and `mic while hidden` shows the level each second.

## When G.A.R.T.H. speaks first

A timer or a reminder comes as a `[scheduled]` turn, a finished task as an `[event]` turn, and those turns' words don't reach the car. G.A.R.T.H. has to choose to say something, with `car_say`, which gives one of three answers:

| `car_say` state | What HQ knows | What happens |
|---|---|---|
| `spoken-queued` | The app's announcement stream is connected and said it's alive in the last 90 s | The app says it when idle, with the panel in front or behind another app |
| `in-car-panel-closed` | No stream, but the phone reported Android Auto in the last 5 minutes | Nothing is spoken. For a timer, a reminder or something urgent, G.A.R.T.H. rings with `call_operator` |
| `not-in-car` | Neither, or the report is stale | `notify_user` only |

HQ places no call itself: that's G.A.R.T.H.'s decision, under `call_operator`'s limits and quiet hours. Finished tasks are never a reason to call, and a task's `[event]` turn can't call anyway, unless `callOnFailure` is on and the task failed.

In the app (`GET /api/car/announcements`, `core/.../voice/Announcements.kt`):

- It holds the stream for the whole session, reconnecting with backoff, and replays by id, so nothing is lost or played twice. Each one expires after 15 minutes by default, and a stale one goes unsaid.
- One plays only from idle, so never over the mic or a reply, with the same focus as a reply. It shows as SPEAKING. Talk interrupts it; that isn't a reply cut short, and it isn't said again.
- If Android refuses it the audio, it tries three times over 20 s, then puts a heads-up on the car's screen (`CarAppExtender`), which opens the panel when tapped. `car_status` then says `notified`, not `played`.
- The next Talk is an ordinary turn. It's told what was announced, so "snooze that" works, and a bare yes straight after one is refused until the draft is read back, because an announcement's words can come from a task.

`CarLinkService` is a foreground service with a permanent notification on the phone. It watches `CarConnection` and reports to `POST /api/car/presence` on change, then every 2 minutes only while on Android Auto. It starts when the launcher icon, the pairing screen or the panel opens, and at boot from then on. If Android stops it or the signal goes, HQ counts the phone as not in the car, so a lost signal never causes a call.

What Android Auto can't do: the panel can't open itself, and the app can't speak until a session exists. **None of this has been tried in a car or on the head unit.**

### Follow-ups

When what G.A.R.T.H. says ends on a question, whether a reply or an announcement, the mic opens by itself 0.3 s later for the answer, with audio focus kept so the music stays paused. If nothing is said within 10 s it closes without a word and the music returns. It doesn't open with the panel hidden, as in reverse; if the mic was already open when the panel went, it stays open for your answer. A tap in the gap counts as the one start.

### Split screen

Because the app is in the navigation category, Android Auto shows it in the dashboard's map card. There's no widget involved.

| What you do | What happens |
|---|---|
| Tap the small card, which opens it full screen | Starts listening, if idle |
| Tap the icon in the launcher | Opens it. Nothing listens until you use Talk |
| Tap the orb or the Talk button when full screen | Same as Talk: starts listening, or ends your turn if you're speaking |

**What's documented:** `onVisibleAreaChanged` gives the part of the surface not covered, and `onClick` "may not be called in some car systems". Google's docs don't mention the card or Coolwalk, don't say what a tap on the card does, and offer no API that says how the app was opened.

**What's inferred,** from one drive in the operator's car (`data/car-trace.jsonl`, 2026-11-04):

- The surface stays 800x405 throughout. Only the visible area changes: 465 wide in the card, 778 full screen. The action strip changes only its height (312 or 383).
- The card tap gave no click we could identify. The visible area went wide with the app left running. This was seen once.
- The launcher stopped the app, and the icon brought it back already at 778.

So `PaneGrowth` counts the visible width growing by 30% or more while the app stays on screen, if the narrower size had lasted a second. It forgets the size whenever the app stops or starts. `TalkTapGate` keeps that to one start if a click arrives as well.

**Still possible:** any other way of widening a live card also listens, such as a heads-up notification, or an icon on the rail if the host doesn't stop the app for that. The trace doesn't show either.

What arrived goes to the log and to Headquarters' `data/car-trace.jsonl`, since the phone has no cable to a computer in the car: `session created` and `new intent` (their action, categories and extra names, not their values), `click at`, `tap on the canvas`, `tap on the Talk button`, `card opened`, visible and stable areas, lifecycle and voice states, never anything said.

## Panels on the car screen

G.A.R.T.H.'s show_ui panels appear on the car screen as they do on the web, every block type drawn natively by `GarthCanvas`: heading, text with bold and code, callout, stats, kv, list, steps, table, bar and line charts, progress, code, task (title and status, kept live), message, image, product, actions and html. This breaks Android Auto's rules, as the orb does, and is why this build stays on the internal track.

- **Every panel fits the screen, with nothing to scroll.** On release 0.1.13 a product card pushed its *Buy now* button off the bottom while the operator was driving, and he asked that a panel always be on one screen, since scrolling while driving is dangerous. `PanelLayout.fitted` lays out every action block's buttons first, together along the bottom at full size (at least 56 by 96), so they are always whole. The rest gets what's left and is squeezed in this order until it fits: pictures, charts and html smaller, at their own shape (caps of 220 down to 80); fewer lines to every paragraph, list item, cell and message (8 down to 2, ending in an ellipsis), and a product's title at 2 lines, subtitle and each detail at 1; a product's note dropped, then its details from the last; then text at 94% and at least 88% of its size. Past that, whatever reaches beyond the bottom is left off and an amber *More on the phone when parked* line says so. The header's title takes 2 lines at most. A car panel has at most 3 buttons, which HQ enforces (`show_ui` refuses more for the car, `CAR_MAX_BUTTONS` in `garth-tools.ts`), so their room is always set aside first: they share a row equally, at least 96 wide (a narrow screen puts them on more rows), with one-line labels cut short by an ellipsis. Should an older HQ send more, the first 3 show under a line such as *2 more buttons on the phone when parked*. Html is never drawn with its text below 88% either, and is cropped only after everything else is as small as it goes: then it shows its top at that size, with the same line under it. A table's columns are each at least their padding and three glyphs wide, a cell takes 3 lines at most, and more columns than fit show the first ones and a line counting the rest. Buttons never go under their minimum size: the rest of the panel gives way to them, and only a screen too small for their rows shows fewer, with a line counting the rest. Whenever anything is left off at any step, a product's note or details included, the line says so; on a screen too short for it beside the buttons, it takes the title's place, in amber. The title takes one line instead of two when two would leave the buttons no room. Layout never throws; a block it can't lay out says so in a line.

- **Where they come from.** The car shows the Car channel's panels. A panel G.A.R.T.H. shows in a car turn goes there; from any other channel, `show_ui` with `target: "car"` puts one there, and `close_ui` with `target: "car"` takes it down. Only G.A.R.T.H.'s own brains can aim at the car, and only with an app paired.
- **The stream.** `GET /api/car/panels` sends the whole set on connect and again whenever it changes: shown, updated in place by id, or closed. A task block arrives with its task's title and status, and is sent again as they change. Private panels such as pairing codes never go. `core/.../panels/PanelStream.kt` holds it open for the session and reconnects with backoff.
- **Messages.** A draft made with `signal_draft` or `phone_sms_draft` in a car turn goes on the car screen by itself, exactly as drafted, marked *Not sent*, and turns to *Sent* when it's sent. Signal messages read with `signal_messages` in a car turn go up as written, newest first. HQ does this rather than relying on G.A.R.T.H. to remember, so the words on screen are the draft's own.
- **Product cards** (`product`) put the picture on the left, fitted to 40% of the width at its own shape and at most 220 tall, with the title, price and details on the right, so both are seen at once. Even with room, the title stops at 3 lines, each detail at 2 and the note at 3, ending in an ellipsis. Under 150 for the text, the picture goes on top. A picture that can't be fetched leaves an *Image unavailable* box.
- **Images** are fetched by the app with its credential (`GET /api/car/image`, which serves only what a car panel shows) and scaled down on the phone.
- **Html** is rendered offscreen in a WebView with no network, into a bitmap. If that fails or takes over 6 s, its first lines are shown as text with a note saying why. **Offscreen WebView rendering hasn't been tried on the phone**; the trace says `panel html drawn` or `panel html as text`.
- **Layout.** Full screen, the panel sits right of the orb; in the dashboard card (narrow) it covers the orb. It keeps to the host's visible area. Panels show one at a time, newest first, with `‹ 1 / 3 ›` to page; a new panel comes to the front. **✕** hides them behind a *Show panels* chip until the chip is tapped or a panel changes.
- **Touch.** Nothing scrolls: an up or down drag or fling does nothing, and a sideways one pages (`onScroll`, `onFling`). Scrolling was removed rather than turned off while moving, because the app has no reliable moving or parked signal and a panel that always fits leaves nothing to scroll. A button's tap sends its words as the operator's message, marked as tapped, and its reply is spoken. A tap off the panel is Talk, as before. A map Pan button is there for hosts that need pan mode before they send drags. **None of this has been tried in the car**: whether the host sends drags and flings on the surface, and how a rotary controller behaves, are open.

### Karaoke mode

Ask G.A.R.T.H. for "karaoke mode" (its `karaoke` tool, `on: false` or "turn off karaoke" to stop). HQ (`apps/hq/src/karaoke.ts`) reads Spotify's player state every 4 s while playing (10 s paused, 15 s with nothing playing; it never plays, pauses or skips), gets the song's line-synced lyrics from LRCLIB (`lrclib.ts`: an answer, including "none" or instrumental, is cached for good per track in memory and in `data/lyrics-cache.json`; a failure to reach LRCLIB is kept apart in memory and retried during the track after 10 s, 30 s, then every 60 s), and keeps one panel, `ui_car_karaoke`, up to date. It sends a new anchor (progress at a moment, by HQ's clock) only on a track change, play or pause, a seek of more than 1.5 s, or every 15 s for drift; the app works out the current line from it by its own clock, using the frame's `sentAt` to allow for the phone's clock differing from HQ's, and redraws at the orb's 10 fps. It turns itself off after 10 minutes paused or idle. With no synced lyrics it shows short plain lyrics still, or a line saying why (*No synced lyrics*, *Instrumental*).

- **The full view, whenever karaoke is on**, on the car as on the web: the current line in large type with its current word on a cyan wash, and up to two lines before and after, dimmed (the web shows three after). LRCLIB has line times only, so **word timing is estimated** in HQ (`lyrics.ts`), by spreading a line's words over the time to the next line, weighted by length.
- **No parked or driving gate**, at the operator's explicit instruction (2026-11-26): he is the app's only user, and when karaoke is on is his choice. Nothing reads the car's speed, gear or brake.
- **Lines only**, when he asks for it (`karaoke {on: true, linesOnly: true}`, default off): the current line alone, changing once a line, with no word moving. Asking again with `on: true` switches between the two at once.
- A search result is taken only within 3 s of the track's length, so another recording's timings never show; otherwise the exact match's plain lyrics, or *No synced lyrics*.
- Its updates don't bring back panels hidden with **✕**. It fits like every panel: the lyrics take the whole viewport, a long line takes two rows and ends in an ellipsis (`LyricsView`).

`core/.../panels` holds the parsing, layout and fitting, paging and tap logic, unit-tested with no Android; `PanelPainter.kt` and `PanelMedia.kt` draw it. `PanelPicturesTest` draws real frames off-device into `/tmp/car-panels`.

## Errors

Each shows the amber orb and is spoken in the phone's own text-to-speech voice, since Headquarters may be what's missing. If the phone has no voice data, you get only the orb.

| What | What you hear |
|---|---|
| Not paired, or the credential was revoked | "This phone isn't paired with Headquarters…" |
| No microphone permission | "I don't have the microphone…" |
| HQ unreachable, after two retries | "I can't reach Headquarters…" |
| No speech | "I didn't hear anything." |
| HQ restarted and lost the turn | "I lost that one…" |
| 90 s with no words | "That's taking a while…" |
| Kokoro failed, HQ otherwise fine | No error: the reply is read in the phone's voice. |
| A call or other app took the audio while you were speaking | Amber, and silence, so as not to talk over it. |
| Music you asked for starts during a reply | No error: the reply stops, since the music has the car's audio now. |

## Security

- **The credential** opens `/api/stt`, `/api/tts`, `POST /api/garth`, the reply stream, the announcement stream with its acknowledgement and keep-alive, the presence report, the trace, the panel stream and the images its panels show, and nothing else. A false presence report can at most make `car_say` say `in-car-panel-closed`, and a call only ever goes to the operator's own number, under its usual limits. HQ stores it hashed, in `car.json` in the secrets directory. On the phone it's encrypted with a key in the Android Keystore. `car_unpair` ends it at once, including open streams and whatever it left queued or running.
- **Tailscale only.** Funnel and Cloudflare requests get a 404 on all of it. HQ also refuses the credential from any address that isn't the tailnet or `tailscale serve`, which rules out the LAN. The app sends it only over HTTPS to a `.ts.net` name, follows no redirects, and has cleartext off.
- **HTTPS, not the phone client's plain `http://100.x`.** With Tailscale off on the phone, plain HTTP to a 100.x address would send the credential onto the carrier's network, while HTTPS just fails. So pairing needs `tailscale serve --bg 4800`, which is the address Chrome on the phone already uses for HQ.
- **A turn from the car is an operator's turn in the Car channel**, and it can use what G.A.R.T.H. can, with these limits, enforced in `garth-tools.ts`. Sending to another person takes a draft, a read-back and a plain spoken yes in a later turn, as on a phone call. A yes after a reply was cut short is refused until the draft is read again. Setup tools (`car_pair`, `phone_pair`, `phone_unpair`, `signal_link`, `spotify_connect`, `call_voicemail_test`) are refused. Saying "reboot" is just words here.
- **What a lost phone can do.** The Keystore key doesn't need an unlocked phone, because Android Auto often runs with the phone locked. So anyone who gets this phone connected to a head unit, with Tailscale on, is the operator to G.A.R.T.H. until you revoke it: they can play music, read Signal messages aloud, send messages by saying yes, and ask G.A.R.T.H. to run commands. There is no PIN, unlike an inbound phone call. **Revoke it from any Headquarters page: "unpair the car app".**

## Set up (once, by hand)

1. Install [Android Studio](https://developer.android.com/studio) and open it once. Accepting the SDK licences is your decision; the build can't run without it.
2. In Studio's **SDK Manager**, install **Android 16 (API 36)**, and under **SDK Tools** install **Android SDK Build-Tools**, **Android SDK Platform-Tools** and **Android Auto Desktop Head Unit Emulator**.
3. Tell Gradle where the SDK is: `echo "sdk.dir=$HOME/Library/Android/sdk" > apps/car/local.properties`

## Build and test

`gradle/wrapper/gradle-wrapper.properties` isn't in the repo, so run Gradle directly, from `apps/car`:

```bash
sh ~/.gradle/wrapper/dists/gradle-8.13-bin/5xuhj0ry160q40clulazy9h7d/gradle-8.13/bin/gradle --no-daemon --console=plain assembleDebug test
```

The APK is `app/build/outputs/apk/debug/app-debug.apk`.

## Pair it (parked)

1. On the HQ machine, make sure HQ has an HTTPS address on the tailnet: `tailscale serve status`, and if it isn't serving port 4800, `tailscale serve --bg 4800`.
2. On the phone, turn Tailscale on, then install the app: `~/Library/Android/sdk/platform-tools/adb install -r app/build/outputs/apk/debug/app-debug.apk`
3. Ask G.A.R.T.H. to pair the car app. A panel shows a QR code and a line of text, good once for 10 minutes.
4. Long-press **G.A.R.T.H.** in the phone's launcher and choose **Pair car**. Paste the text, or scan the code and open the link, then check the name it shows and tap **Pair**.
5. Allow the microphone when asked. If you decline, the app tells you in the car, and offers the prompt again here.

## Run in the Desktop Head Unit

These steps follow Google's [DHU guide](https://developer.android.com/training/cars/testing/dhu). They need your phone, on Android 9 or later with Android Auto up to date.

1. On the phone, turn on developer options and USB debugging, then connect it by USB and unlock it.
2. Turn on Android Auto developer mode: **Settings > Apps > See all apps > Android Auto > Advanced > Additional settings in the app**, then **About**, tap **Version and permission info** 10 times, and tap **OK**.
3. In Android Auto, open the overflow menu and tap **Start head unit server**. In **Settings > Previously connected cars**, make sure **Add new cars to Android Auto** is on.
4. Forward the port: `~/Library/Android/sdk/platform-tools/adb forward tcp:5277 tcp:5277`
5. Keep a log running for the beep question: `~/Library/Android/sdk/platform-tools/adb logcat -s GarthTone GarthCar`
6. Start the head unit:

   ```bash
   cd ~/Library/Android/sdk/extras/google/auto
   chmod +x ./desktop-head-unit
   ./desktop-head-unit
   ```

7. Accept the terms on the phone if asked, then open **G.A.R.T.H.** from the car launcher.

The head unit takes its voice input from this computer's microphone, so macOS may ask to let your terminal use it. Google's guide doesn't say how that input reaches `CarAudioRecord` specifically. If the app says "I didn't hear anything" while you're talking, check `mic closed` in the log, and try the head unit console's `mic reject off`.

### What to check

- [ ] Tap Talk with music playing. It pauses, listening starts immediately, and no beep plays.
- [ ] Say something. The reply in G.A.R.T.H.'s voice, and music resumes afterwards.
- [ ] **Music between sentences:** with Spotify playing, ask something that runs a tool (the weather, a task). Music pauses while you speak, comes back while it thinks, pauses for each sentence, and comes back in a gap of more than about a second. No stutter between sentences spoken back to back, and the whole reply is heard. `data/car-trace.jsonl` shows `focus requested for …` and `focus released …` lines for each phase, and any `focus change … ignored`.
- [ ] Tap Talk during a reply. It stops at once and listens.
- [ ] Say nothing for 10 seconds: "I didn't hear anything."
- [ ] Turn Tailscale off on the phone and tap Talk: "I can't reach Headquarters." (after about 3 seconds of retries once you've spoken).
- [ ] "Unpair the car app" from a Headquarters page, then Talk: "This phone isn't paired…". Pair again afterwards.
- [ ] **The word beginning each reply isn't cut off.** The lead-in is 300 ms (`LEAD_IN_MILLIS`).
- [ ] **In a moving car:** whether road noise rises above the speech threshold. The log prints the loudest level per recording (`mic closed: loudest window rms …`). If recordings run on, the threshold needs raising for the car; tap Talk to end them.

- [ ] **Panel in front:** ask for a one-minute timer. It's spoken when it fires, and music pauses and resumes.
- [ ] **Panel behind Maps or Spotify:** the same. If you hear nothing, check the log for `focus refused` and see whether a notification appeared on the car screen.
- [ ] **Panel closed, on Android Auto:** the same. G.A.R.T.H. rings you. Check `car connection type 2` in the log.
- [ ] **Not on Android Auto:** the same. A notification only, and no ring.
- [ ] **Talk during an announcement** stops it and listens, and "snooze that" makes sense.
- [ ] **Into reverse, parked with a clear view:** ask something, shift while the orb says thinking, and again while it's speaking. You should hear the whole reply with the camera up, and find the orb in the right state afterwards. If you hear nothing, check `data/car-trace.jsonl` for `session destroyed` and `focus change`, and the Car channel for whether the reply was written.
- [ ] **Into reverse mid-sentence:** start a long sentence, shift halfway through, and keep talking for several seconds. The recording shouldn't end until you stop, and the whole sentence should be sent, including the part after the shift. The trace should show `session stopped in LISTENING` with no `now TRANSCRIBING` until after you stop, and `mic while hidden` levels above 0.012 while you talk. If the end of the sentence is missing, the mic lines in the table under [When the panel is hidden](#when-the-panel-is-hidden) say why.
- [ ] **Out of reverse while talking:** shift in, then back out while still speaking. The panel returns showing listening, and Talk ends the turn.
- [ ] **Quiet in reverse:** shift while talking, then stop. It should send within about 2 s of you stopping, and the mic shouldn't stay open.
- [ ] **Small card:** with the app in the dashboard card, tap the card once. It opens full screen and listens, once, and stays listening. The trace shows `card opened`.
- [ ] **Launcher icon:** open the launcher and tap G.A.R.T.H. It opens idle, with no `card opened` in the trace. Tap Talk to speak.
- [ ] **Rail icon, if your car shows one:** with the app in the card, tap its icon on the rail. Note what the trace shows, including any `new intent`.
- [ ] **After a phone restart,** the notification is back without opening the app.

### Listening feedback

Version 0.1.1 removes the start and stop beeps. The orb still shows listening and processing states, and the microphone opens immediately without waiting for a cue. The speech reply retains its audio lead-in so the first word is not cut off.

## Why the orb can change without using up the limit

The host allows five templates per task and closes the app if more arrive, but a refresh doesn't count. [The docs](https://developer.android.com/training/cars/apps/library/template-restrictions) defer to each template for what a refresh is. `PaneTemplate`'s docs in library 1.7.0 say it's a refresh if "the template title has not changed, and the number of rows and the title (not counting spans) of each row ... have not changed". The image isn't in that list.

So the title, the one row and its text must stay fixed, and `TalkScreenTest` fails if they don't. The library won't build a pane with no rows, which is why the row exists. The first head unit run confirmed it: four whole turns, no host error.

## Getting it into the real car

[Google's docs](https://developer.android.com/training/cars/testing) require a trusted installation source such as Google Play for this Car App Library app. A plain `adb install` and Android Auto's unknown-sources option do not cover it.

For a **first Play release**, use **Play Console → Test and release → Testing → Internal testing**, with a **release-signed, non-debuggable AAB**. Create the GARTH app in Play Console if needed, configure Play App Signing, add the phone's Google account as a tester, upload the AAB, complete any required setup and review the release before rolling out only to the internal track. Then open the tester opt-in link with that account and install through Play. The first link may take several hours to become available. An internal test is not publicly searchable. See [Google's internal-testing instructions](https://support.google.com/googleplay/android-developer/answer/9845334).

**Internal App Sharing is a separate feature**, not a shortcut around registering the app and uploader permissions. The standalone sharing uploader rejected our first upload because the app was not published/available and the uploader was not authorized. Its debug-signed bundles cannot be used for an Internal Test Track release. Once the app and permissions are in place, sharing can be useful for later quick builds; see [Google's sharing instructions](https://support.google.com/googleplay/android-developer/answer/9844679).

The prepared release bundle is on the laptop's Desktop under `GARTH-Internal-Test`, with checksums, the public upload certificate, validation results and upload instructions. The dedicated upload key and password remain in the laptop's private `~/.local/share/headquarters/car-signing` directory, outside the repo; keep a secure backup for future updates. The earlier `GARTH-Play-Test` folder contains the Internal App Sharing debug build, which is not the first-track release bundle.

Google's installed signature can differ from the sideloaded build. Android may require uninstalling the old **car app**, which removes its pairing; pair again afterwards. The separate GARTH web app is unaffected. Keep Tailscale connected and test in the car while parked. Play account checks, required declarations and any review are still controlled by Play Console; a successful local build does not prove real-car visibility or microphone audio.

The release build's `HostValidator` uses the library's sample allowlist of hosts. This prototype has not been approved for a public store release.

## What the phone's music apps play

Since 0.1.17 the phone app can read what any music app is playing from Android's media sessions, tell Headquarters, and carry out its
pause, play, next, previous, seek and jump-in-the-queue commands. It exists because the official Jellyfin app doesn't report playback to
its server over Android Auto, so Headquarters' Jellyfin tools and karaoke saw nothing. The full account, the wire format and the limits are
in [docs/jellyfin.md](../../docs/jellyfin.md#the-phones-media-session-jellyfin-over-android-auto).

- **Off by default.** It reads nothing until the operator turns on **Notification access** for G.A.R.T.H. in Android's settings (the pairing
  screen has a button). `MediaListenerService` is the listener Android needs for that, and it overrides nothing: no notification is read,
  stored or sent.
- **Only media metadata goes to Headquarters**, over the car credential: package and app name, title, artist, album, length, playback state,
  position (as an age, from `elapsedRealtime`), speed, the controls on offer, and the queue's titles and ids. No audio, no notifications.
  Spotify (Headquarters reads it from Spotify's own API) and this app's sessions are skipped (`MediaPolicy.DEFAULT_DENY`).
- **Where it runs:** in `CarLinkService`, the foreground service that already keeps the app alive through Android Auto and with the screen
  off, so no new service or background permission. The manifest adds the listener service, a `<queries>` entry for `MediaBrowserService`
  (so app names can be read; not `QUERY_ALL_PACKAGES`), and nothing else.
- **Code:** `core/.../media/` (pure: `PhoneMedia.kt` state mapping, anchor maths, session choice; `MediaReport.kt` the wire body;
  `MediaCommands.kt` parsing and running commands; `MediaLink.kt` the reporter, change detection and the commands stream) and, in `app`,
  `PhoneMediaReader` (the MediaSessionManager adapter). Tests: `core/src/test/.../media/`.
- **Not tried** on a phone or in a car.

## Car Songs on connecting (0.1.18)

When the phone connects to Android Auto, `CarLinkService` sends Headquarters one `POST /api/car/connected` (after an 8 s settle; once per
drive and once per 10 minutes, `CarConnectGate`), with whether any music is playing and whether a call is on. Headquarters decides, and starts
the Jellyfin playlist Car Songs (by default resuming the last Jellyfin song and its order, `carAutoplay` `resume`; or `shuffle` / `inorder`), unless the setting is `off`, music already plays, a call is on or he said "not this drive". If
it will try, its reply says `wake: true` and the app connects to the Jellyfin app's media browser service (`MediaAppWaker`; held while it
plays since 0.1.22, 20 s before) when it sees no Jellyfin session. Details, the order of the rules and what is untried: [docs/jellyfin.md](../../docs/jellyfin.md#car-songs-when-the-phone-connects-to-android-auto-car-app-0118).
Code: `core/.../voice/CarConnectGate.kt` (pure, tested), `app/.../CarLinkService.kt`, `MediaAppWaker.kt`. HQ: `apps/hq/src/car-autoplay.ts`.

## Waking Jellyfin on request (0.1.22)

When G.A.R.T.H.'s `music` tool finds no Jellyfin player anywhere and he asked to play, resume, jump to a song or shuffle, Headquarters sends
two new commands over the media command link, and the app answers each when it's done rather than at once:

- `wakeMediaApp`: `MediaAppWaker` binds the Jellyfin app's `MediaBrowserService` with a `MediaBrowser` (allowed from the background; nothing
  on screen, no sound) and answers once the app's media session or service is up, binding once more after 8 s and giving up at 15 s. The
  binding is held while Jellyfin plays, so its process stays up, and let go after 10 minutes without playing.
- `startFromBrowse`: browses the app's tree (library views, then the playlist by title, then its songs) and sends `playFromMediaId` for the
  song asked for, a random one with shuffle mode switched on first, or the first. The Jellyfin app queues the whole playlist from that song.

Only `org.jellyfin.mobile` (`WakePolicy`), never during a phone call. Every media report now carries `features`, so Headquarters knows not
to send these to an older app; with an older app the tool says "the phone app is too old to wake Jellyfin; open it once". A media button
and any activity or notification were considered and rejected (docs/jellyfin.md, "Waking the Jellyfin app").
Code: `core/.../media/MediaCommands.kt` (`WakeApp`, `StartFromBrowse`, `WakePolicy`, `BrowsePick`; tested in `WakeCommandsTest.kt`),
`MediaLink.kt` (answers that come later), `app/.../MediaAppWaker.kt`, `PhoneMediaReader.kt`. **Not tried on a phone**; it needs this
release on the phone (Play internal track) before anything changes there.
