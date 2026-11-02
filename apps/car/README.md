# G.A.R.T.H. car panel

A native Android Auto app, built with the Car App Library in the IoT category: one Talk button and a still orb that changes with state, because Android Auto forbids animation while driving. Tap Talk, speak, and the reply plays through the car in G.A.R.T.H.'s voice. Your music pauses for the turn. Nothing on the car screen needs reading.

This is a standalone Gradle project. It has no `package.json`, so the pnpm workspace ignores it. HQ's side is `apps/hq/src/car.ts`.

| Module | What |
|---|---|
| `core` | State machine, turn controller, end-of-speech rules, PCM and WAV handling, and the trip to Headquarters. Plain Kotlin; tests need no Android SDK. |
| `app` | The car app (`TalkScreen`, the car mic, audio focus, cues, playback), HQ over HTTPS, the phone's pairing screen and the Keystore-backed credential. |
| `orbgen` | Draws the orb PNGs. Only needed if you change the look. |

Talk does one thing: tapped while listening it ends your turn, tapped anywhere else it starts listening and cuts off whatever was happening, including a reply.

## How a turn goes

1. Talk takes exclusive audio focus, which pauses music, and plays one beep. The car's mic opens once the beep is over, so it can't hear the beep as your first word.
2. Recording ends by the browser's rules (`apps/web/src/stt.ts`): RMS over 0.012 is speech, 1.3 s of quiet after speech ends it, 10 s with no speech gives up, 110 s is the limit. They're judged over 43 ms windows, as in the browser, not per buffer. Two beeps mark the end.
3. The audio goes to `POST /api/stt` as 16 kHz mono float32 PCM. The words go to `POST /api/garth` with a `messageId`, so a resend after a dropped connection is no second turn.
4. `GET /api/car/replies?turn=<messageId>` streams that turn's sentences and state, and only that turn's. A dropped stream picks up where it left off. Each sentence becomes Kokoro audio through `POST /api/tts`.
5. Focus goes back when the reply ends, and music resumes.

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

- **The credential** opens `/api/stt`, `/api/tts`, `POST /api/garth` and the reply stream, and nothing else. HQ stores it hashed, in `car.json` in the secrets directory. On the phone it's encrypted with a key in the Android Keystore. `car_unpair` ends it at once, including open streams and whatever it left queued or running.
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
4. Open **G.A.R.T.H.** from the phone's launcher. Paste the text, or scan the code and open the link, then check the name it shows and tap **Pair**.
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

- [ ] Tap Talk with music playing. It pauses, and you hear one beep.
- [ ] Say something. Two beeps, then the reply in G.A.R.T.H.'s voice, and music resumes afterwards.
- [ ] Tap Talk during a reply. It stops at once and listens.
- [ ] Say nothing for 10 seconds: "I didn't hear anything."
- [ ] Turn Tailscale off on the phone and tap Talk: "I can't reach Headquarters." (after about 3 seconds of retries once you've spoken).
- [ ] "Unpair the car app" from a Headquarters page, then Talk: "This phone isn't paired…". Pair again afterwards.
- [ ] **The word beginning each reply isn't cut off.** The lead-in is 300 ms (`LEAD_IN_MILLIS`).
- [ ] **In a moving car:** whether road noise rises above the speech threshold. The log prints the loudest level per recording (`mic closed: loudest window rms …`). If recordings run on, the threshold needs raising for the car; tap Talk to end them.

### The beeps

The first head unit run didn't sound 150 ms `ToneGenerator` tones on `STREAM_MUSIC`, with focus granted. The cause isn't proven. There are at least two candidates: the car's audio stream opening too slowly for so short a tone, and music-stream audio being held back while exclusive focus has paused media. The change covers both: cues are now 300 ms or longer after a 300 ms silent lead-in, and they use the same `USAGE_ASSISTANT` route as the focus request and the reply. `GarthTone` in logcat shows when each cue's first frame moved, which output it was routed to, and how much played. That shows what left the phone, not what reached the speakers, so it takes your ears as well:

- Beep heard, with `first frame after` a few hundred ms or more: a slow stream was plausibly part of it.
- `NOTHING PLAYED`, or routed somewhere other than the car: routing is the problem. Try another usage in `SPEECH_ATTRIBUTES`.
- Log looks fine but silence: the head unit is dropping that route, and the reply will be silent too.

## Why the orb can change without using up the limit

The host allows five templates per task and closes the app if more arrive, but a refresh doesn't count. [The docs](https://developer.android.com/training/cars/apps/library/template-restrictions) defer to each template for what a refresh is. `PaneTemplate`'s docs in library 1.7.0 say it's a refresh if "the template title has not changed, and the number of rows and the title (not counting spans) of each row ... have not changed". The image isn't in that list.

So the title, the one row and its text must stay fixed, and `TalkScreenTest` fails if they don't. The library won't build a pane with no rows, which is why the row exists. The first head unit run confirmed it: four whole turns, no host error.

## Getting it into the real car

[Google's docs](https://developer.android.com/training/cars/testing) say that to test in a real vehicle the app must come from a trusted source such as Google Play, and that the unknown-sources option doesn't cover Car App Library apps. Internal App Sharing or an Internal Test Track avoids Play review, but both need a Play developer account. A plain `adb install` won't reach the car.

The release build's `HostValidator` also uses the library's sample allowlist of hosts, and a Play listing with a microphone in a car app may be looked at more closely.
