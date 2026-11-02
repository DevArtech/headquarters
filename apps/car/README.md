# G.A.R.T.H. car panel (phase 1)

A native Android Auto app, built with the Car App Library in the IoT category: one Talk button and a still orb that changes with state. **Phase 1 is fake**: Talk walks through the states on timers, with a beep when listening starts and two when it stops. It doesn't use the microphone or contact Headquarters.

This is a standalone Gradle project. It has no `package.json`, so the pnpm workspace ignores it.

| Module | What |
|---|---|
| `core` | State machine, turn controller, audio interfaces and fakes. Plain Kotlin; tests need no Android SDK. |
| `app` | The car app: `TalkScreen`, focus, tones, and `CarMicVoiceCapture` (written, not yet used). |
| `orbgen` | Draws the orb PNGs: `sh gradlew --configure-on-demand :orbgen:run`. Only needed if you change the look. |

Real audio goes behind the `VoiceCapture`, `TurnBackend` and `ReplyPlayer` interfaces in `core/.../Ports.kt`; `GarthSession` is where the fakes are swapped out.

Talk does one thing: tapped while listening it ends your turn, tapped anywhere else it starts listening and cuts off whatever was happening. Every fourth turn of the fake fails on purpose, so you can see the amber error orb.

## Set up (once, by hand)

1. Install [Android Studio](https://developer.android.com/studio) and open it once. Accepting the SDK licences is your decision; the build can't run without it.
2. In Studio's **SDK Manager**, install **Android 16 (API 36)**, and under **SDK Tools** install **Android SDK Build-Tools**, **Android SDK Platform-Tools** and **Android Auto Desktop Head Unit Emulator**.
3. Create the Gradle wrapper's settings file, which isn't in the repo yet. From the repo root:

   ```bash
   cat > apps/car/gradle/wrapper/gradle-wrapper.properties <<'EOF'
   distributionBase=GRADLE_USER_HOME
   distributionPath=wrapper/dists
   distributionUrl=https\://services.gradle.org/distributions/gradle-8.13-bin.zip
   distributionSha256Sum=20f1b1176237254a6fc204d8434196fa11a4cfb387567519c61556e8710aed78
   networkTimeout=10000
   validateDistributionUrl=true
   zipStoreBase=GRADLE_USER_HOME
   zipStorePath=wrapper/dists
   EOF
   ```

4. Tell Gradle where the SDK is:

   ```bash
   echo "sdk.dir=$HOME/Library/Android/sdk" > apps/car/local.properties
   ```

## Build and test

```bash
cd apps/car
sh gradlew assembleDebug     # app/build/outputs/apk/debug/app-debug.apk
sh gradlew test              # state machine and template tests
```

Before the SDK is installed, only `sh gradlew --configure-on-demand :core:test` can run.

## Run in the Desktop Head Unit

These steps follow Google's [DHU guide](https://developer.android.com/training/cars/testing/dhu). They need your phone, on Android 9 or later with Android Auto up to date.

1. On the phone, turn on developer options and USB debugging, then connect it by USB and unlock it.
2. Install the app: `~/Library/Android/sdk/platform-tools/adb install -r app/build/outputs/apk/debug/app-debug.apk`
3. Turn on Android Auto developer mode: **Settings > Apps > See all apps > Android Auto > Advanced > Additional settings in the app**, then **About**, tap **Version and permission info** 10 times, and tap **OK**.
4. In Android Auto, open the overflow menu and tap **Start head unit server**. In **Settings > Previously connected cars**, make sure **Add new cars to Android Auto** is on.
5. Forward the port: `~/Library/Android/sdk/platform-tools/adb forward tcp:5277 tcp:5277`
6. Start the head unit:

   ```bash
   cd ~/Library/Android/sdk/extras/google/auto
   chmod +x ./desktop-head-unit
   ./desktop-head-unit
   ```

7. Accept the terms on the phone if asked, then open **G.A.R.T.H.** from the car launcher.

### What to check

- [ ] The app appears in the launcher and opens. If it doesn't, turn on **Unknown sources** in Android Auto's developer settings and try again. Google's docs say that setting doesn't apply to Car App Library apps, so note whether it makes any difference.
- [ ] **The template limit:** run at least four whole turns without tapping back. Each one is five state changes. If the refresh rule holds, you never see a host error and the app never closes. This is the check no unit test can make.
- [ ] Six different orbs show: cyan idle, bright cyan with chevrons listening, broken blue-violet ring transcribing, violet thinking, tall teal bars speaking, and amber ring on the fourth turn.
- [ ] Start music first: it pauses when you tap Talk and resumes after the turn. Both tones are audible.
- [ ] Tapping Talk works in every state, and returning to the launcher mid-turn stops the turn.
- [ ] How big the orb and button actually are. The host lays out the pane, so the app can't set the button's size.

## Why the orb can change without using up the limit

The host allows five templates per task and closes the app if more arrive, but a refresh doesn't count. [The docs](https://developer.android.com/training/cars/apps/library/template-restrictions) defer to each template for what a refresh is. `PaneTemplate`'s docs in library 1.7.0 say it's a refresh if "the template title has not changed, and the number of rows and the title (not counting spans) of each row ... have not changed". The image isn't in that list.

So the title, the one row and its text must stay fixed, and `TalkScreenTest` fails if they don't. The library won't build a pane with no rows, which is why the row exists.

## Getting it into the real car

[Google's docs](https://developer.android.com/training/cars/testing) say that to test in a real vehicle the app must come from a trusted source such as Google Play, and that the unknown-sources option doesn't cover Car App Library apps. Internal App Sharing or an Internal Test Track avoids Play review, but both need a Play developer account. A plain `adb install` won't reach the car.
