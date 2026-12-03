# Starting G.A.R.T.H. from a steering-wheel button

Research only, 2026-11-15. Nothing here has been built or tried in the car. The question is how a deliberate press on or near the wheel could make the car app (`apps/car`) start listening, without the launcher icon ever starting listening on its own (that rule stays, see `apps/car/README.md` → Split screen).

Labels: **proven** means Google documents it or it was tested here; **likely** means it's well supported by reports or by how Android works; **untested** means nobody has tried it.

## What the app gives us to work with

- The app is a Car App Library 1.7.0 app in the **navigation** category (`GarthCarAppService`, `minCarApiLevel` 5, the car reports API 8). Every launch reaches `GarthSession.onCreateScreen(intent)` or `onNewIntent(intent)`, and both already write the intent's shape to `data/car-trace.jsonl`.
- **Launcher and card launches carry no action and no data** (proven, from the trace): `action null, categories null, data false, extras [GH.TargetComponent, androidx.car.app.extra.SESSION_INFO_BUNDLE, (PROJECTION_CONFIGURATION,) AppKey]`. Any intent that comes with an action or a data URI can therefore be told apart from the icon, and the icon rule stays intact.
- HQ already keeps a stream open to the app (`GET /api/car/announcements`), and the mic can already open on its own after a question. Both are routes for "listen now" that don't depend on how the app was launched.
- Limit (from the README): the app can't open its own panel, and nothing works until a car session exists.

## 1. The wheel's voice button: reserved

**Proven reserved, as far as Google documents it.** Google says it and the car makers decide how the assistant is invoked ("hotword … steering wheel button, or onscreen affordance"). Car apps get voice only by drawing their own mic button and recording with `CarAudioRecord`. The Car App Library release notes up to 1.9.0-alpha03 (2026-10-07) never mention key events, the steering wheel, push-to-talk or media buttons. No API lets an app receive or intercept the button.

- **Short press** opens Gemini, which has replaced Assistant on Android Auto ("Switch to Google Assistant" was gone by October 2026). Users report there's no way to pick another assistant: Alexa set as the phone's default still got Google on the AA mic.
- **Long press** usually goes to the car's own voice system, which Android Auto doesn't see. That depends on the car (likely).
- The new 1.9.0-alpha API `NavigationManager.setVoiceAssistantCapabilities` / `NavigationVoiceAssistantCapabilities` tells Gemini what a navigation app can do, for example to answer "navigation status (Gemini only)". It works in the other direction, from the app to Gemini, and it is alpha. It does not hand the button to the app (proven by its description; we haven't read the API reference).

Not viable on its own. It can still be the first half of option 2.

## 2. Through Gemini: press the voice button, then say a phrase

### 2a. "Navigate to G.A.R.T.H." via the navigation intent: likely the best no-hardware route

Google documents that Gemini and Assistant send navigation apps on Android Auto an intent with action `androidx.car.app.action.NAVIGATE`, category `DEFAULT` and a `geo:` URI such as `geo:0,0?q=Googleplex&entry=assistant` (proven, documented). The app reads it in `onCreateScreen` / `onNewIntent`. G.A.R.T.H. is already a navigation-category app, so it can declare the filter.

- **What he'd press:** the voice button (or "Hey Google"), then say something like "navigate to Garth".
- **How the app tells:** the intent has action `…NAVIGATE` and a `geo:` URI, unlike the icon's null action. The app listens only for that intent. It could also take `q` as the start of what he said, for example "navigate to … what's on my calendar", but that's a gimmick: Gemini may rewrite or geocode it.
- **The catch:** Gemini picks the app from **Settings → Google → Gemini (or Assistant) → Default navigation app** (proven: Google's own test guide uses this setting). With G.A.R.T.H. as the default, every spoken "navigate to X" goes to G.A.R.T.H. instead of Google Maps. G.A.R.T.H. would have to pass real destinations on to Maps itself (`CarContext.startCarApp` with a `geo:` intent; untested). Without the default, Gemini may ask which app to use, or just use Maps (untested).
- **Also untested:** whether Gemini on Android Auto still sends the intent to a non-Maps app today. TechRadar reported a fix for odd voice behaviour with non-Maps navigation apps, so it works at least in part. Also untested: whether it reaches an app that's only on the internal track, and whether Gemini announces "Navigating to…" first.
- **Needs:** an intent filter on `GarthCarAppService`, handling in `GarthSession` (if the intent is `NAVIGATE` with a `geo:` URI, start listening once, using `TalkTapGate`, the same one-start rule the card tap uses), possibly forwarding real destinations to Maps, a version bump and a Play internal release, and the default-navigation setting on the phone.
- **Icon rule:** kept, since the icon never sends `NAVIGATE`.

### 2b. App Actions (`shortcuts.xml` capabilities): not available for this app

Google's App Actions for Cars page says car implementations support only `GET_PARKING_FACILITY` and `GET_CHARGING_STATION`, and "only for car apps that … declare support for the POI app category" (proven). `OPEN_APP_FEATURE` and custom intents aren't supported in cars. Third parties say the old App Actions are being retired in favour of AppFunctions. Google hasn't announced it on the car pages. Not viable.

### 2c. "Hey Google, open Garth": works as a launch, but probably looks like the icon

Assistant used to open Android Auto apps by name, and Gemini probably still does (likely; not checked on Gemini). The intent will most likely look the same as the launcher's (untested), so it can't safely trigger listening.

**Free test, no code or release needed:** say "Hey Google, open G.A.R.T.H." in the car, then read the `session created` / `new intent` lines in `data/car-trace.jsonl`. If an extra appears that the launcher never sends, that alone could be the trigger.

## 3. Media buttons (play/pause, next, previous): don't

The head unit's media keys go to the media session Android Auto treats as the current media app (likely: documented for one app, and reports say the wheel's track buttons stay with Spotify). To get them, G.A.R.T.H. would have to become the active media session, which means taking over from Spotify. A long press or double press of play/pause wouldn't solve this. Android Auto turns the press into `onPause` / `onPlay` for one session, and the app never sees the raw timing. Even if it did, Spotify would stop getting play/pause, the media card would show G.A.R.T.H., and music could stop or fail to resume. That conflicts with the existing "music pauses for the turn and resumes after" behaviour.

Viable: **no**. It would break Spotify control.

## 4. Phone buttons and the telecom trick: too hacky

A self-managed `ConnectionService` gets `onAnswer` when the wheel's answer button is pressed, but only while a call is **ringing**. With no call, the phone button opens the Android Auto dialer or Gemini, depending on the car. G.A.R.T.H. would have to fake an incoming call to catch the press. That's a ringtone, a call card and an audio route change every time, and Play policy doesn't allow fake calls. The real version already exists: HQ can phone him with `call_operator` and he answers with the wheel button. That's a call, not a car turn, and memory says not to use calls as a fallback for car speech.

Viable: **no**.

## 5. Everything else

### 5a. A Bluetooth (BLE) button clipped to the wheel: the most reliable real button

Android Auto doesn't forward phone key events to car apps. Car App Library apps have no key handling (proven by the API). So the button has to go to the **phone app**, which then tells the car session to listen.

- **Generic HID "selfie" remotes** send a key such as volume-up or Enter. They need an accessibility service with `flagRequestFilterKeyEvents`, and with the phone locked on Android Auto, key events like this are generally dropped (likely, per reports; Button Mapper needs ADB for screen-off). The remote also pairs as a keyboard, and volume-up still turns up the volume. **Not recommended.**
- **Flic 2 (BLE, about $30, sticks on or clips to the wheel)** has its own Android library (`flic2lib-android`, open source). `CarLinkService`, which already runs as a foreground service in the car, could hold the button connection itself with no Flic app. A press sends "start listening" to the live car session. That bypasses Android Auto entirely: no Gemini, no default-app changes, no conflict with Spotify.
  - **Simpler but slower variant:** the Flic app's "Internet Request" posts to an HQ endpoint, and HQ pushes a "listen" event down the stream the car app already holds. This needs a new HQ endpoint, a token in the Flic app and Tailscale on the phone. One developer reported Flic presses stopping after about an hour in the background. The in-app library under our own foreground service avoids that dependence.
  - **What he'd press:** the Flic button. A click could listen, a hold could end the turn, if he wants that.
  - **Needs:** a Bluetooth permission (`BLUETOOTH_CONNECT` / `BLUETOOTH_SCAN`) and the library, a pairing screen in `PairActivity`, a "listen" hook from the service into `VoiceController` (through `TalkTapGate`), a Play internal release and the button itself.
  - **Untested and the key risk:** whether `CarAudioRecord` can open when the G.A.R.T.H. panel isn't the screen in front, for example with Maps full screen. The README says the mic stays open while hidden, as in reverse, but opening it from hidden hasn't been tried. If it can't, the press could also show the heads-up (`CarAppExtender`) that opens the panel. Also untested: Flic latency, and BLE range with the phone in a mount.
  - **Icon rule:** kept, since the icon never touches it.

### 5b. Android Auto custom assistant, Pixel options

- **Choosing a different assistant for Android Auto:** not possible. Android Auto uses Gemini only (likely, consistent reports).
- **Android Auto's custom shortcut tile and "Gemini actions"** in the launcher put a Gemini command on a **screen** tile, not on the wheel. It's the same as tapping the panel, so not useful.
- **Pixel 11 Quick Tap or squeeze gestures:** these are on the phone, which sits in a mount. Not a wheel press, and Android Auto locks the phone screen anyway. Not useful.

## Summary

| Option | What he presses | Code + release | Phone setting | Reliability | Icon rule |
|---|---|---|---|---|---|
| 2a Gemini "navigate to Garth" | Voice button + phrase | Yes | Default nav app = G.A.R.T.H. (Maps loses voice nav unless forwarded) | Untested; depends on Gemini | Kept |
| 2c "open Garth" | Voice button + phrase | Only if the trace shows a difference | None | Likely looks like the icon | Kept only if it can be told apart |
| 5a Flic 2 in the app | Flic on the wheel | Yes | Pair once | Likely good; mic-from-hidden untested | Kept |
| 1 Voice button directly | — | — | — | Not possible | — |
| 3 Media buttons | — | — | — | Breaks Spotify | — |
| 4 Call button | — | — | — | Fake calls; against policy | — |

## Recommendation

1. **Now, free:** in the car, press the voice button and say "open G.A.R.T.H.", then check `data/car-trace.jsonl` for a distinctive extra. That decides 2c with no code.
2. **Best real button: a Flic 2 on the wheel, handled inside the app's `CarLinkService`** (5a). It's the only option that is a true one-press button, doesn't depend on Gemini's routing and doesn't take anything from Spotify or Maps. The one thing to prove first is that the mic can open when the panel isn't in front.
3. **No-hardware fallback:** 2a, but only if he's willing to make G.A.R.T.H. the default navigation app and accept routing real "navigate to" requests on to Maps.

## Sources

- [Plan voice actions (Android for Cars design)](https://developer.android.com/design/ui/cars/guides/ux-requirements/voice-actions)
- [About voice interaction (AAOS)](https://source.android.com/docs/automotive/voice/voice_interaction_guide)
- [Car App Library release notes](https://developer.android.com/jetpack/androidx/releases/car-app) (latest update 2026-10-07)
- [App Actions for Cars](https://developer.android.com/develop/devices/assistant/cars)
- [Navigation app intents for Gemini and Assistant](https://developer.android.com/develop/devices/assistant/intents-assistant-nav-app)
- [Test interoperability with Google services](https://developer.android.com/training/cars/testing/gas-intents)
- [Build a navigation app](https://developer.android.com/training/cars/apps/navigation)
- [Enable playback control (media)](https://developer.android.com/training/cars/media/enable-playback)
- [Android Authority: no choice of assistant in Android Auto](https://www.androidauthority.com/android-auto-voice-assistants-choice-3578184/)
- [Android Central: Gemini replacing Assistant on Android Auto](https://www.androidcentral.com/apps-software/android-auto/gemini-for-android-auto-is-starting-to-replace-google-assistant)
- [TechRadar: voice fix for non-Maps navigation apps](https://www.techradar.com/computing/websites-apps/android-auto-behaving-weirdly-with-voice-commands-if-you-dont-use-google-maps-a-fix-is-rolling-out-now)
- [Reddit: wheel track buttons stay with Spotify](https://redlib.ssps.io/r/AndroidAuto/comments/1l5ntzx/is_there_a_way_to_keep_specific_steering_wheel)
- [flic2lib-android](https://github.com/50ButtonsEach/flic2lib-android), [SIGNL4 Flic integration (Internet Request)](https://docs.signl4.com/integrations/flic/flic.html)
- [Stack Overflow: shutter-remote key events stop with the screen off](https://kaweah.freedombox.rocks/kiwix/stackoverflow.com_en_all_2023-11/questions/70982435/android-app-with-camera-shutter-onkeyevent-when-screen-is-locked-or-off)
