# Jellyfin music

G.A.R.T.H. can see and remote-control what the operator plays in the **official Jellyfin Android app**, and karaoke mode (lyrics on
the web and the car) follows it. HQ plays nothing itself: it talks to the server's Sessions API, and the app, which registers as a
controllable session and reports its playback, does the playing. The code is `apps/hq/src/jellyfin.ts`; the tests are
`apps/hq/test/jellyfin*.test.ts`, against a fake Jellyfin server.

## Setup (once)

```
scripts/jellyfin-setup.sh <the operator's Jellyfin user id>
```

The user id (32 hex digits) is in Jellyfin's Dashboard, Users (the URL of a user's page holds it). The script runs on the Headquarters
machine, as HQ's user, without tracing. It:

1. proves HQ's sealed credential store can be written (nothing is made if not);
2. runs `scripts/jellyfin-setup.py` in the lab's `recs` pod (`kubectl -n media exec -i deploy/recs`, which has the lab's own Jellyfin URL
   and admin key in its environment), which makes an API key named **Headquarters** (`POST /Auth/Keys?app=Headquarters`), or finds the
   one that exists, and reads it back from `GET /Auth/Keys`;
3. saves only that key in the credential store, as a login named "Jellyfin" with use `jellyfin` (username: the user id; site:
   `jellyfin.artzima.dev`), never over an existing one; and
4. tries it through HQ's own client, counting the operator's controllable sessions.

The key is never printed, never in argv, the environment or a file, and is in no tool's or route's answer. Run again, it only checks the
saved key. **To re-create it**: revoke the key named Headquarters in Jellyfin (Dashboard, API Keys), delete the "Jellyfin" login in HQ
(Settings, Credentials), run the script again. If HQ's key is refused, G.A.R.T.H. says so and points here.

`integrations_status` shows whether it is configured (never the key).

## Where HQ reaches Jellyfin

`https://jellyfin.artzima.dev` (public, through Cloudflare; about 0.2 s from the Headquarters machine). The tailnet names
`jellyfin` and `jellyfin.tailnet-example.ts.net` didn't resolve from the Headquarters machine on 2026-11-29, so the public name is the default.
`HQ_JELLYFIN_URL` changes it, but its host must be one of `jellyfin.artzima.dev`, `jellyfin`, `jellyfin.tailnet-example.ts.net`
(`JELLYFIN_HOSTS` in `credentials.ts`), so the key can't be pointed elsewhere. Redirects are refused. The key goes in the
`Authorization: MediaBrowser ... Token="..."` header, never the URL.

## The tools (G.A.R.T.H. only)

They are in `INTEGRATION_TOOLS`, gated exactly as Spotify's: served only to G.A.R.T.H.'s own brains, run only in a turn the operator
started, refused to guests, never given to dispatched agents or outposts. They change what he hears, so they act only on his word.

### `music`: the one tool for the car (`music.ts`)

`music` is the only music tool the car channel needs: `action` is `play`, `pause` (`stop` is the same), `resume`, `next`, `previous`,
`jump` or `now_playing`; `song` is his words (artist or album allowed), `playlist` defaults to Car Songs, `shuffle` starts a playlist
shuffled. The model makes one call and the tool decides the route and **checks the result in the real player**: its sentence is only
ever what it saw afterwards, never a command's own "done" (the Jellyfin app over Android Auto answers "done" to pause, previous and
skipToQueueItem and then ignores them). The car prompt (`carGuide` in `garth.ts`) tells the model to use only this tool in the car;
the older `jellyfin_*` tools stay registered for other channels and say "prefer `music`".

Decision flow, with up to 25 s in all and a return the moment the effect is seen (polling each second, at most 9 s per route):

1. Read the player: the phone's media session if fresh, else the server's session (`Jellyfin.nowPlaying`).
2. Already in the wanted state (paused / playing / that song)? Say so, send nothing.
3. **pause, resume, next, previous**: send by the phone's media session; poll for the effect (paused; playing; a different track;
   for previous, a different track, or a restart which then gets one more previous). No effect: send the same thing to the Jellyfin
   server's session and poll again.
0. **Nothing anywhere** (no phone reading and no server session) and the action is `play`, `resume`, `jump` or `shuffle`: wake the
   Jellyfin app on the phone first (see "Waking the Jellyfin app" below), then go on. `pause`, `stop`, `next`, `previous` and
   `now_playing` never wake it: with nothing loaded there is nothing to pause or skip, and the sentence says "nothing is playing ...
   Ask me to play music and I'll start it".
4. **jump / play with a song**: skip to it in the phone's queue if it is there; else a server jump in the running queue; else a
   server `PlayNow` of the playlist (default Car Songs) with the song as the start item; else the phone starts the playlist at the
   song from the Jellyfin app's own library (`startFromBrowse`, below); else the song alone from the library.
5. **play with no song**: resume what is loaded (phone, then server); with nothing loaded, resume his last song from
   `last-jellyfin.ts` if one is remembered, else start Car Songs from the top: by the server, else by the phone's `startFromBrowse`
   (at his last song if it's in Car Songs, else the first). `shuffle: true` or another playlist always starts afresh.
6. A song that loads but sits paused or stopped (the 2-second stall) gets about 3 s to start, then one resume by the same routes.
7. A reading that already showed the wanted state before the command is not accepted as proof (the server's session can be old).

8. **shuffle** (the playlist playing now, else `playlist`, else Car Songs), in this order:
   A. the phone: `setShuffle` through the media session (the car app sends MediaSessionCompat's `SET_SHUFFLE_MODE` custom action,
      which the Jellyfin app's media3 session turns into its player's shuffle), then `next`. Proven only when the new song is not the
      one due next in order (the app keeps its queue in playlist order). Tried only when the phone's report lists `setShuffle` in
      `can`, which car apps from after 0.1.19 send when the session offers it (`PlaybackStateCompat.ACTION_SET_SHUFFLE_MODE`).
   B. the server: Car Songs (or the named playlist) started afresh with its songs in a random order (needs the app's server session,
      which it usually lacks over Android Auto). No shuffled copy of the playlist is made: Jellyfin Android 2.7.x plays any playlist it
      starts by itself **sorted by name** (`PlaylistLibraryPage`, `ItemSortBy.SORT_NAME`), so a pre-shuffled playlist wouldn't keep its
      order on the phone, and a second playlist with the same songs would make the queue's playlist name ambiguous (it is found by titles).
   B2. the phone: `startFromBrowse` with shuffle: shuffle mode on in the Jellyfin app's player, then a random song of the playlist
      started, so the first song of the shuffled order plays at once and the rest follow shuffled. The route after a wake, since a woken
      app has no server session. If the phone then reports shuffle off, he hears that a random song started and the playlist carries on
      in order (spoken); else "Shuffle on; now playing ..." (quiet).
   C. a jump to a random song in the phone's queue (never the playing one or the one due next). Its sentence says shuffle couldn't be
      turned on and that the playlist carries on in order, and it is spoken (`quiet: false`). A and B return `quiet: true`.
   Another playlist than the one playing can only be started by the server (B). A queue identified as another playlist with exactly
   the asked playlist's songs (a copy) still counts as the asked one. When A or C can't be used, `tried` says why
   (`the phone's shuffle (not tried: …)`); before 2026-11-30 that skip was silent.

   **Trace.** Each shuffle writes lines (what was read, which route was sent, what was read back) to the HQ log as `[music] …`, and
   the last 40 lines show in `integrations_status` → `musicTrace`. The phone's report (car apps after 0.1.20) carries `diag`: the
   session's PlaybackState custom actions (id and name), the actions bits, its extras' keys, and the shuffle and repeat modes read
   through `MediaControllerCompat`. These show in `integrations_status` → `phoneMedia.session`, and in `data/car-trace.jsonl` as a
   `media session …` line each time they change, plus `media command setShuffle …` lines (how it was sent, and the mode 1.5 s later).
   When the phone reports its shuffle mode, A checks it after `setShuffle` and sends no `next` if it still reads off.

   **What the Jellyfin app offers (from jellyfin-android source, master, read 2026-11-30).** Over Android Auto it plays in
   `sessionbrowser/LibraryService`: a media3 `MediaLibraryService` with its own ExoPlayer. Its callback (`SessionBrowserCallback`) has
   no custom commands, custom layout, shuffle or repeat code of its own. Shuffle there can only come from media3's built-in
   `COMMAND_SET_SHUFFLE_MODE` through its legacy session. Not yet proven on the phone: the `diag` above will show it. The web player
   (`webapp/RemotePlayerService`) is a different, framework `MediaSession` with no queue, no shuffle and no custom actions. Its
   commands map only to play/pause/next/previous/stop/seek. The app's **server** session belongs to that web client. A server PlayNow
   (B) goes to the web client, not to the Android Auto player. The web client also takes the GeneralCommand `SetShuffleQueue`.

### Waking the Jellyfin app (car app 0.1.22, built 2026-11-30, untried on the phone)

**Why.** On 2026-11-30 `music` answered "the Jellyfin app isn't running on the phone" while the car app was reporting and holding its
command link. The only wake was the car-connected one (`MediaAppWaker` on HQ's `wake: true`, 20 s), and nothing could start music in a
woken app: the Jellyfin app plays nothing on a bare `play` with an empty player (no `onPlaybackResumption`), and its server session
belongs to its WebView, which a wake doesn't start.

**The mechanism (Android).** The car app binds the Jellyfin app's `MediaBrowserService` with a framework `MediaBrowser`, the door
Android Auto uses (`sessionbrowser/LibraryService`, exported with the `android.media.browse.MediaBrowserService` action). Binding an
exported service is allowed from the background on every Android version, shows nothing and plays nothing. The service's `onCreate`
signs in from the app's saved login without the WebView and creates its media session. The connection is **held**, not dropped: while
the car app's foreground service holds it the Jellyfin process stays up and can play even if Android refuses its own foreground start
from the background. It is let go once the app has not been playing for 10 minutes, or when the reader stops. If the first bind hasn't
connected in 8 s it's dropped and made once more; the phone answers within 15 s.

Considered and not used: a media button to the app (the Jellyfin app declares no `MEDIA_BUTTON` receiver, and
`AudioManager.dispatchMediaKeyEvent` can't choose the app and would play whatever played last, Spotify included); any activity,
full-screen intent or notification (they put Jellyfin in front of him, or need a tap).

**Starting music in it (`startFromBrowse`).** The car app browses the tree as Android Auto would: the root's library views, then each
view's children (at most 6 views) for a browsable item titled like the playlist (case and punctuation ignored; a unique prefix
counts), then the playlist's songs (sorted by name by the app). It picks the song asked for (his words, " by artist" allowed), else
with shuffle a random one, else the first, and sends `playFromMediaId` to the app's session. The app then queues the whole playlist from
that song. With shuffle, MediaSessionCompat's `SET_SHUFFLE_MODE` custom action goes first: the app's player keeps the mode when new
items are set. The phone answers within 14 s with what it started, or why not ("Immortals isn't in Car Songs", "wouldn't list its
library (is it signed in?)").

**The commands.** Over the existing command link: `{cmd: "wakeMediaApp", package}` and `{cmd: "startFromBrowse", package, playlist,
song?, shuffle?, orFirst?}`. Both are answered later (when the session is up, or when play was sent), not at once: HQ waits 20 s for a
wake and 17 s for a start. Only `org.jellyfin.mobile` (`WAKE_PACKAGES` in `phone-media.ts`; `WakePolicy` in the car app): HQ refuses any
other package without sending, and the car app refuses it again. The car app refuses both during a phone call (`AudioManager` mode in
call, in communication or ringing). The car app's every report carries `features: ["wakeMediaApp", "startFromBrowse"]`; a car app
whose reports lack it (0.1.21 and older) is never sent them, since it would drop them unanswered.

**In `music`.** Waking happens only for `play`, `resume`, `jump` and `shuffle` when neither the phone nor the server shows a player.
The call's budget grows to 45 s (early return on success). After the phone says the app is up, HQ looks for 3 s for a phone reading or
a server session; a server session (the WebView ran) is then used by the usual routes, else `startFromBrowse`. A start from the phone
is never sent after a wake was barred or failed (it binds the app too). Limits and sentences:

- At most 3 wakes per 10 minutes (per HQ process): "... I've woken it 3 times in the last 10 minutes already without it staying up,
  so I didn't try again. It needs opening there".
- During a call HQ is on (`callActive` in `twilio-call.ts`) or one on the phone: "a call is on, so I didn't wake the Jellyfin app".
- A car app too old: "... the phone app is too old to wake Jellyfin; open it once (the car app update fixes this)", at once.
- The car app not connected: "... isn't connected to HQ to wake it. It needs opening there".
- The wake failed: "the Jellyfin app isn't running and didn't start in the background. It needs opening there. I tried waking ...".
- Woken but nothing played: "the Jellyfin app started in the background, but nothing would play in it. I tried ...".

`integrations_status` → `phoneMedia.canWakeJellyfin` says `yes`, `old app` or `not connected`; the car trace gets `media wake ...` and
`media start ...` lines; HQ's log and `musicTrace` get `wake: ...` and `phone start ...` lines.

**Proven:** HQ unit tests with fakes (`test/music.test.ts`, `test/phone-media.test.ts`) and the car app's Kotlin unit tests
(`WakeCommandsTest.kt`, `MediaLinkTest.kt`: parsing, allow-list, the call refusal, the playlist and song picking, the answer-later
stream, the report's features). **Untried on the real phone:** that the bind creates a session the reader lists, how long that takes,
that the browse tree's titles match as read from the source, that `playFromMediaId` from a non-Android-Auto controller plays, that
shuffle mode survives the start, and that playback keeps going after Android refuses the app's own foreground start. Read
`data/car-trace.jsonl` after the first try.

Result: `{ ok, said, quiet, tried? }`. `said` is one sentence in the form he hears ("Playing Immortals by Fall Out Boy, number 161 of 194
in Car Songs.", "Paused.", "Skipped; now playing X by Y, number n of m in Car Songs."), or, on failure, what's wrong and what was tried
("I couldn't pause: the Jellyfin app ignored it; ... I tried the phone's pause (answered done, but nothing changed); then the server's
pause (...)"; "the Jellyfin app isn't running on the phone, so there is no player to see or control. It needs opening there" only when
every route failed). In a car turn, after a verified start or song change (`play`, `resume`, `next`, `previous`, `jump`) the runner
returns `quiet: true` with `reply: "No response requested"`, which the reply filter drops, so nothing is spoken and the music isn't
paused by his own assistant. A pause, `now_playing` and every failure are spoken. Outside the car `quiet` is always false.

| Tool | What |
| --- | --- |
| `jellyfin_status` | Song, artist, album, position and length, playing or paused, the playlist it belongs to (found by matching the queue's songs against his playlists), "12 of 193", the next songs, repeat, shuffle, device. Read-only. |
| `jellyfin_control` | `pause`, `resume`, `toggle`, `next`, `previous`, `stop`, `seek` (`toSeconds` or `bySeconds`). One request each, to the picked session. |
| `jellyfin_play` | `query` (song "Dracula by Tame Impala", album or playlist), `playlist`, or `itemId`; `startSong` / `startPosition` for part-way into a list; `shuffle`; `when` now, next or last; `alone`. A song that is in the running playlist **jumps there** and the playlist carries on; `alone: true` (or a song not in the queue) plays it alone. |
| `jellyfin_queue` | With nothing, lists the running playlist from the current song. With `name` or `position` it jumps to that song: a `PlayNow` of the queue's own item ids with `startIndex`, so the playlist keeps playing from there. |
| `jellyfin_playlist_add` | `song` (his words, optionally "by" an artist or "from" an album, e.g. "Immortals from the Big Hero 6 soundtrack") and `playlist` (default Car Songs). Searches his library (`Items`, Audio), adds only a sure match (exact title, and every artist or album word in the song's artist or album) with `POST /Playlists/{id}/Items?ids=&userId=`, says when it's there already, names up to 3 closest results otherwise, and says plainly when the song isn't in the library. A 401 or 403 on the write is "Jellyfin refused to change" the playlist. Touches no session. |

Errors are sentences G.A.R.T.H. can say, e.g. "No Jellyfin app is open and controllable right now: open the Jellyfin app on the phone,
then try again". Which session: the operator's (`GET /Sessions?ControllableByUserId=`), that supports remote control and isn't HQ's own,
the one with music playing (most recent report first), else the most recently active.

Limits: a queue longer than 200 songs is sent as a 200-song window from the start song (a URL limit); search matches titles on the
server and ranks by title and artist in HQ ("Stand by Me" is tried as a title too); Jellyfin's session doesn't say which playlist a queue
came from, so it is recognised by holding exactly a playlist's songs.

## Karaoke

`karaoke` follows whichever player is active (`combinePlayers` in `karaoke.ts`): a source that is playing wins, with both or neither
playing it stays with the last one followed (Spotify first). While Jellyfin plays, Spotify is read only every 12 s. A source that fails is
passed over while the other answers; if all fail, Spotify's own sentence is said, as before. Jellyfin's state is the same
`PlayerState` (title, artists, album, exact duration, position, playing, anchor time), so lyrics are looked up from LRCLIB by title,
artist, album and the exact duration, as for Spotify, and the nudge and the 300 ms drift resync apply unchanged. Its track ids are
`jf:<item id>`; HQ polls it every 2 s while playing.

### How accurate the position is

A Jellyfin session carries `PositionTicks` **as the app last reported it**, and `LastPlaybackCheckInDate`, the server's time of that
report. Nothing in between is known, so HQ makes an anchor (position P at instant T) and lets karaoke advance it by wall-clock time:

- T is the report's time plus an offset learned from reports seen to change between two polls (`ReportClock`): such a report arrived
  within the last poll interval, so the smallest recent (poll time - report time) is the clock offset plus under one poll interval. The
  first report seen is never used for the offset (it might be old); until then the offset is 0.
- So the error is the offset's error (under a poll interval, 2 s at worst, typically a few hundred ms once a few reports are seen) plus
  the app's own read-to-send delay and the drift of the phone's media clock over the gap (tens of ms), plus whatever the app's reported
  position is off from what is heard (Bluetooth or car audio delay, which the per-song nudge covers).
- A pause, seek or track change is only noticed at the next report, but the app sends one at once on those; HQ then polls every 2 s.
- The websocket (`/socket`, `SessionsStart`) pushes the same session list on a timer; it carries the same last-reported position, so it
  gives faster polling at best, not fresher positions. HQ polls instead. `jellyfin-watch.ts --ws` counts the pushes.

**Not measured yet.** The build session could not run kubectl (no approval), so it never read the live server: the app's real
reporting interval and the websocket's push rate are unknown. Jellyfin clients usually report every few seconds (about 5 to 10 s is
common), which is why the anchor is built as above. To measure it, play a song in the Jellyfin app and run (read-only, prints no key):

```
cd apps/hq && node --import tsx src/jellyfin-watch.ts 120 --ws
```

It prints a line for each report the app makes: the gap since the previous one, the position it carries, its drift against the wall
clock (what a karaoke anchor would have to correct), and how old it was when seen. `jellyfin_status` also says "reports about every N
seconds" once it has seen two.

## What needs a real test on the phone

Everything here is proven against a fake Jellyfin; none of it has driven the real app. To try it: open the Jellyfin app and play from
"Car Songs", then say to G.A.R.T.H.: "what's playing in Jellyfin", "pause", "next", "jump to <a song in the playlist>"; then turn on
karaoke and check that the lyrics line up (nudge if they're early or late), and watch the logs with `jellyfin-watch.ts` as above.

## Display

The web UI has no Spotify now-playing card to reuse, so there's no Jellyfin one; karaoke's panel (`ui_car_karaoke`) already shows on
the car from HQ's own messages, so a Jellyfin song shows there with no car-app change.

## The phone's media session (Jellyfin over Android Auto)

**Why.** The official Jellyfin Android app doesn't report playback to the server while it plays through Android Auto (jellyfin-android
#433; seen live 2026-11-29: `/Sessions` showed the phone with `NowPlayingItem` null while a song played). Everything above reads that
server session, so it saw nothing. Android Auto itself reads the app's **media session**, so the G.A.R.T.H. car app on the phone
(`apps/car`, `PhoneMediaReader`) reads it too, tells HQ, and carries out HQ's controls. It works for any music app, not only Jellyfin.

**Off until you grant it.** Android only lets an app list other apps' media sessions if it has *Notification access*. Turn it on once:
open the app's phone screen (long-press the launcher icon, **Pair car**), tap **Notification access**, switch on G.A.R.T.H. There is a
listener service for this (`MediaListenerService`) and it does nothing: it overrides no method, so no notification is read, stored or
sent. Until the access is on, the app reads no media and sends only `{"access": false}`, once. (Sideloaded builds on Android 13+ may
also need *Allow restricted settings* in the app's info page first; a Play install doesn't.)

**What leaves the phone, and only to HQ over the car credential** (`POST /api/car/media`): the app's package and name; the song's
title, artist, album and length; the playback state (`playing`, `paused`, `buffering`, `stopped`); the position, its age and the same
instant as a phone epoch time; the playback speed; the names of the controls the app offers (`play`, `pause`, `next`, `seek`,
`skipToQueueItem`...); and the queue: each entry's queue id, title and subtitle (up to 500 entries, a window around the playing one
beyond that), which goes only when it changed (a heartbeat carries a hash of it instead). Text is cut to 160 characters. **Never**: any
notification, any audio, any other app data, any contact or location. Spotify and the car app's own sessions are never reported
(`MediaPolicy.DEFAULT_DENY` in `core/.../media/PhoneMedia.kt`; add a package there to leave another app alone). Which session is
reported: the one playing (else buffering); with none playing, the one that played last if it's still there, else the most recently
active.

**When it reports.** On a real change after a 250 ms settle (song, state, queue, a seek, the controls), never faster than every 0.4 s,
and a heartbeat every 15 s while playing and 45 s otherwise. A change is only sent if something differs: apps update their state often
with nothing new in it. Android's own media session API can't read repeat or shuffle, so `jellyfin_status` over the phone shows
neither. Car apps after 0.1.20 read both through `MediaControllerCompat` and send them only in `diag`, for diagnosis and for
`music` shuffle's check (see 8 above).

**Exact position.** The app works out the position with `SystemClock.elapsedRealtime`, which a clock change on the phone can't disturb,
and sends "position P was true `ageMs` before this was sent" (`anchorEpochMs` is the same instant on the phone's wall clock, kept for the
record). HQ's anchor is its time of receipt, less the age, less half the app's last measured round trip: the two clocks never need to
agree, and the error is the network's one-way time minus its half-round-trip estimate (tens of ms on the tailnet), not the 2 s poll that
the server route cost. The per-song karaoke nudge still covers car or Bluetooth audio delay.

**Staleness.** HQ keeps the latest report in memory only, with its age. A `playing` or `buffering` report is stale after 30 s without a
heartbeat, a paused or stopped one after 150 s. Stale means HQ falls back to the server. "Connected" in `integrations_status`
(`phoneMedia`) means the app reported in the last 150 s or holds the commands stream, and it shows `notificationAccess`: granted or not.

**Controls.** The app holds `GET /api/car/media/commands` open (server-sent events) while the reader runs, and HQ sends
`{id, cmd, package, ...}`: `play`, `pause`, `playPause`, `stop`, `next`, `previous`, `seek` (`positionMs`), `skipToQueueItem`
(`queueId`) and `setShuffle` (`on`, after 0.1.19 only), through the session's `MediaController.transportControls`. The app answers with `POST /api/car/media/ack`:
`done` (the app was sent the command; whether it obeyed shows in the next report), `refused` (with a note: the phone is now playing a
different app than the `package` HQ named, a seek past the end, a queue entry that's gone, an app with no queue, an app that threw) or
`no session`. HQ waits 8 s, and then says it couldn't tell. No command that isn't one of these is accepted either way.

**The tools.** `jellyfin_status`, `jellyfin_control` and `jellyfin_queue` use the phone when its report is fresh (the device then reads
"Jellyfin for Android via the phone"), and the server otherwise; for a control or jump they also need the commands stream (without it
the server is asked, which still reaches an app that registered as controllable). A phone that answers *refused* or *no session* is
not retried through the server, nor a command that went unanswered, so one request is never done twice. The playlist's name comes from
the server: HQ looks for his playlist whose songs have exactly the queue's titles (needs the Jellyfin key, and the whole queue sent).
A jump finds the song by name in the queue the phone reported and sends its queue id; if the app shows no queue, G.A.R.T.H. says so
plainly. `jellyfin_play` still goes to the server (it starts a playlist in the app); the phone's reports then follow it. The tools'
gating is unchanged: G.A.R.T.H.-only, operator-started turns.

**Karaoke** reads the phone first for the Jellyfin slot of `combinePlayers` (`phoneOrJellyfin` in `karaoke.ts`), with the exact anchor,
polled from memory every second, and falls back to the server's reading when the phone has nothing fresh. Lyrics are looked up by title,
artist, album and duration as for Spotify; the nudge and the drift resync are unchanged. Track ids are `ph:<package>:<title>|<artist>|<length>`.

**Limits and abuse.** Reports are capped at 256 KiB, 500 queue entries and 40 per 10 s (over that is a 429); only the car credential,
from the tailnet, reaches these routes (`CAR_ROUTES` in `car.ts`). HQ logs counts and states only, never a title, queue or token;
unpairing the car app clears what the phone last said.

**Not tried on a phone.** The Kotlin parts have unit tests (anchor maths, session choice, state mapping, change detection, the reporter's
timing against a fake clock, command parsing and execution) and HQ's are tested against fakes, but nothing has run against a real Android
Auto session or the real Jellyfin app: whether the Jellyfin app exposes a queue and `skipToQueueItem` through its media session, how often
it updates its playback state, and whether Android keeps the reader alive with the screen off are all unknown until a drive.

## Car Songs when the phone connects to Android Auto (car app 0.1.18)

**Why.** Android Auto's "Start music automatically" is on, but the official Jellyfin app answers "Tap to start songs" and doesn't resume
by itself. So when the phone connects to the car, Headquarters starts the playlist **Car Songs** in the phone's Jellyfin app.

**The trigger.** In `CarLinkService` the car app already observes `CarConnection.type`. On `CONNECTION_TYPE_PROJECTION` it waits 8 s (so
the car's own auto-resume shows itself), then sends one `POST /api/car/connected` with `{"mediaPlaying": bool, "inCall": bool}` (media
sessions it can read, and `AudioManager.mode` for a call). `CarConnectGate` (Kotlin) allows one event per drive and one per 10 minutes.
Leaving projection ends the drive. The route is on the car credential's list (`CAR_ROUTES`).

**What HQ decides** (`apps/hq/src/car-autoplay.ts`, tested against a fake clock and a fake Jellyfin), in this order:

1. The setting `carAutoplay`: `off`, `resume` (default), `shuffle` or `inorder`. Change it with `update_settings`, read it with `get_settings`.
   `resume` is described below; `shuffle` and `inorder` play Car Songs shuffled or in its order.
2. "Not this drive": `car_autoplay` with action `skip` (also works before he sets off; ends with the drive); `allow` takes it back.
3. Not on a call. Not if anything plays on the phone (the app's report, HQ's fresh phone-media reading, or Spotify's own player).
4. Then, in `resume` mode, the last song (see "Resume" below); with no memory, or if the song can't be placed in a playlist, Car Songs
   shuffled. In the other modes `jellyfin_play` on the playlist Car Songs, on a **phone** Jellyfin session only (client "Jellyfin Android"), never a browser's,
   at the phone's own volume. Spotify is never touched.
5. If the Jellyfin app has no controllable session, HQ retries every 5 s for 45 s. HQ's answer to the phone says `wake: true` when it is
   going to try, and the app then connects to the Jellyfin app's `MediaBrowserService` (`MediaAppWaker`) if it sees no Jellyfin
   media session, which gives the app's process a reason to start. It sends no play command. From car app 0.1.22 the connection is
   held while the app plays and let go after 10 minutes without playing (before: 20 s); see "Waking the Jellyfin app".
6. If it still can't (no session, no playlist, Jellyfin unreachable): one quiet log line (`[car-autoplay]`), and a note that
   `car_autoplay` status returns, for G.A.R.T.H. to say when he next asks. Nothing is announced in the car.

**Resume (the default).** HQ remembers the last Jellyfin song the phone reported (`apps/hq/src/last-jellyfin.ts`, fed by the media reader,
Jellyfin app only): title, artist, album, the whole queue's titles in the order the app played them (so a shuffle is kept), where the song
is in it, and its position. It is saved to `jellyfin-last.json` in HQ's data folder (mode 0600), when the song or its state changes and at
most every 15 s while playing, so it survives an HQ restart. A paused or stopped app keeps the position it had. On connecting, HQ names the
playlist the remembered queue matches (else Car Songs), plays that playlist's songs **in the remembered order starting at the song**, and
seeks to the saved position if it was more than 10 s in and not within 15 s of the end; otherwise the song starts from its beginning, and
the playlist carries on from there. With no memory at all HQ asks Jellyfin's own play history (`UserData` DatePlayed, last song) and
resumes that if it is in Car Songs, from its start. Failing that, or if the song isn't in any playlist, it plays Car Songs shuffled.
Limits: the app shows no repeat or shuffle setting, so only the *order* is kept (a repeat-all setting isn't); a queue over 200 songs is
cut to 200 from the song on; a queue of the phone's other music (not a playlist) can't be resumed and falls back to Car Songs.

**Not tried on a phone or in a car.** Unknown until a drive: whether the app's seek takes effect right after a play (HQ waits 2.5 s),
whether the Jellyfin app registers a server session when its browser service
is bound while the app is closed (if not, the 45 s window passes and the note says so; opening the Jellyfin app once, or leaving it running
in the background, is the workaround), how long after connecting its session appears, and whether the media reading is settled 8 s in.
