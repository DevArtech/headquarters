package com.headquarters.garth.car

import android.content.ComponentName
import android.content.Context
import android.media.MediaMetadata
import android.media.session.MediaController
import android.media.session.MediaSession
import android.media.session.MediaSessionManager
import android.media.session.PlaybackState
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.support.v4.media.session.MediaControllerCompat
import android.support.v4.media.session.MediaSessionCompat
import android.util.Log
import androidx.core.app.NotificationManagerCompat
import com.headquarters.garth.car.audio.MainThreadScheduler
import com.headquarters.garth.car.hq.HttpHqApi
import com.headquarters.garth.car.hq.PairingStore
import com.headquarters.garth.car.media.CommandResult
import com.headquarters.garth.car.media.MediaCommandStream
import com.headquarters.garth.car.media.MediaCommander
import com.headquarters.garth.car.media.MediaPolicy
import com.headquarters.garth.car.media.MediaReporter
import com.headquarters.garth.car.media.MediaTransport
import com.headquarters.garth.car.media.QueueEntry
import com.headquarters.garth.car.media.SessionChooser
import com.headquarters.garth.car.media.SessionDiag
import com.headquarters.garth.car.media.SessionInfo
import com.headquarters.garth.car.media.stateTraceKey
import com.headquarters.garth.car.media.stateTraceLine

/**
 * Reads what any music app on the phone is playing, from Android's media sessions, reports it to Headquarters, and carries out
 * the few controls Headquarters asks for. It exists because the Jellyfin app doesn't tell its server what it plays over Android
 * Auto (jellyfin-android #433), and a media session is what Android Auto itself reads.
 *
 * Off until the operator gives the app Notification access in Android's settings (see [accessGranted]): until then it reads
 * nothing, sends nothing about music, and says only that access isn't granted. Lives in [CarLinkService], which already keeps
 * the app running through Android Auto sessions and with the screen off.
 *
 * Only a session's metadata (title, artist, album, length), playback state and position, and queue titles are read. Never a
 * notification, never audio. Everything runs on the main thread, as the MediaSession callbacks do.
 */
class PhoneMediaReader(private val context: Context) {
    private val main = Handler(Looper.getMainLooper())
    private val store = PairingStore(context)
    private val listener = ComponentName(context, MediaListenerService::class.java)
    private val policy = MediaPolicy.default(context.packageName)
    private val chooser = SessionChooser(policy)
    private val controllers = HashMap<MediaSession.Token, Pair<MediaController, MediaController.Callback>>()

    /** The AndroidX controller for each session, for what Android's own one can't read: shuffle and repeat modes. */
    private val compats = HashMap<MediaSession.Token, Pair<MediaControllerCompat, MediaControllerCompat.Callback>>()
    private val compatTrouble = HashMap<MediaSession.Token, String>()

    /** The last diagnostics line traced per package, so the trace gets a line only when what a session offers changes. */
    private val tracedDiag = HashMap<String, String>()
    private val tracedState = HashMap<String, String>()
    private val labels = HashMap<String, String>()
    private val scheduler = MainThreadScheduler()
    private var manager: MediaSessionManager? = null
    private var watching = false
    private var stopped = false
    private var access = false

    private val sessionsChanged = MediaSessionManager.OnActiveSessionsChangedListener { list -> attach(list.orEmpty()) }

    private val reporter = MediaReporter(
        read = ::read,
        api = ::api,
        scheduler = scheduler,
        post = { task -> main.post { task() } },
        elapsed = SystemClock::elapsedRealtime,
    )

    /** Wakes the Jellyfin app in the background and starts playlists in it, for HQ's music tool (see [MediaAppWaker]). */
    private val waker = MediaAppWaker(context, hasSession = ::hasSession, playing = ::isPlaying)

    private val commands = MediaCommandStream(
        api = ::api,
        handle = ::handle,
        post = { task -> main.post { task() } },
        later = ::later,
    )

    private fun api() = store.load()?.let { HttpHqApi(it.url, it.credential) }

    /** Call when the service starts, and whenever the app opens: it notices a grant made since, and reports again. */
    fun refresh() {
        if (stopped) return
        val granted = accessGranted(context)
        if (granted != access) {
            access = granted
            if (granted) watch() else unwatch()
        }
        if (store.load() == null) return
        if (granted) commands.start()
        reporter.refresh()
    }

    fun stop() {
        stopped = true
        unwatch()
        commands.stop()
        reporter.stop()
        waker.releaseAll()
        main.removeCallbacks(recheck)
    }

    private val recheck = object : Runnable {
        override fun run() {
            if (stopped) return
            if (accessGranted(context) != access) refresh()
            main.postDelayed(this, RECHECK_MILLIS)
        }
    }

    init {
        main.postDelayed(recheck, RECHECK_MILLIS)
    }

    private fun watch() {
        if (watching) return
        val m = context.getSystemService(MediaSessionManager::class.java) ?: return
        manager = m
        try {
            m.addOnActiveSessionsChangedListener(sessionsChanged, listener, main)
            watching = true
            attach(m.getActiveSessions(listener))
        } catch (e: SecurityException) {
            // access was withdrawn between the check and the call
            Log.w(TAG, "Android refused the media sessions: Notification access isn't there", e)
            access = false
        }
    }

    private fun unwatch() {
        if (watching) {
            try {
                manager?.removeOnActiveSessionsChangedListener(sessionsChanged)
            } catch (_: RuntimeException) {
                // nothing to undo
            }
            watching = false
        }
        for ((controller, callback) in controllers.values) controller.unregisterCallback(callback)
        controllers.clear()
        for (token in compats.keys.toList()) dropCompat(token)
        compatTrouble.clear()
    }

    /** An AndroidX controller on the same session: it asks the session for its extra binder, after which the modes can be read. */
    private fun addCompat(token: MediaSession.Token) {
        try {
            val compat = MediaControllerCompat(context, MediaSessionCompat.Token.fromToken(token))
            val callback = object : MediaControllerCompat.Callback() {
                override fun onSessionReady() = reporter.changed()
                override fun onShuffleModeChanged(shuffleMode: Int) = reporter.changed()
                override fun onRepeatModeChanged(repeatMode: Int) = reporter.changed()
            }
            compat.registerCallback(callback, main)
            compats[token] = compat to callback
        } catch (e: RuntimeException) {
            // a session that went away, or one that refuses: the diagnostics say so, and nothing else depends on it
            compatTrouble[token] = "unavailable: ${e.javaClass.simpleName}"
        }
    }

    private fun dropCompat(token: MediaSession.Token) {
        compats.remove(token)?.let { (c, cb) ->
            try {
                c.unregisterCallback(cb)
            } catch (_: RuntimeException) {
                // already gone
            }
        }
        compatTrouble.remove(token)
    }

    /** The session list changed: follow exactly these, and report. */
    private fun attach(list: List<MediaController>) {
        val live = list.map { it.sessionToken }.toSet()
        for (token in controllers.keys.toList()) if (token !in live) {
            controllers.remove(token)?.let { (c, cb) -> c.unregisterCallback(cb) }
            dropCompat(token)
        }
        for (controller in list) {
            if (controllers.containsKey(controller.sessionToken)) continue
            val callback = object : MediaController.Callback() {
                override fun onMetadataChanged(metadata: MediaMetadata?) = reporter.changed()
                override fun onPlaybackStateChanged(state: PlaybackState?) = reporter.changed()
                override fun onQueueChanged(queue: MutableList<MediaSession.QueueItem>?) = reporter.changed()
                override fun onSessionDestroyed() {
                    main.post { if (!stopped && access) attach(safeSessions()) }
                }
            }
            controller.registerCallback(callback, main)
            controllers[controller.sessionToken] = controller to callback
            if (policy.permits(controller.packageName)) addCompat(controller.sessionToken)
        }
        reporter.changed()
    }

    private fun safeSessions(): List<MediaController> = try {
        manager?.getActiveSessions(listener).orEmpty()
    } catch (e: SecurityException) {
        emptyList()
    }

    private fun read(): MediaReporter.Reading {
        if (!access) return MediaReporter.Reading(false, null)
        val now = SystemClock.elapsedRealtime()
        val infos = controllers.values.map { (c, _) -> info(c, now) }
        val chosen = chooser.choose(infos)
        chosen?.let { s ->
            // every change of state, song, queue or mode goes to the trace, with the position of a session that isn't playing: a song
            // that ended with playback stopped shows here, with the queue it left behind
            val key = s.stateTraceKey()
            if (tracedState[s.pkg] != key) {
                tracedState[s.pkg] = key
                CarTrace.line(s.stateTraceLine())
            }
        }
        chosen?.diag?.let { d ->
            // what the chosen session offers goes to the car trace once per change, so a test drive shows it without asking HQ
            val line = d.traceLine(chosen.pkg)
            if (tracedDiag[chosen.pkg] != line) {
                tracedDiag[chosen.pkg] = line
                CarTrace.line(line)
            }
        }
        return MediaReporter.Reading(true, chosen)
    }

    /** Whether any music app on the phone is playing or buffering now. False without Notification access: HQ's own reading covers that. */
    fun anythingPlaying(): Boolean = controllers.values.any {
        val s = it.first.playbackState?.state
        s == PlaybackState.STATE_PLAYING || s == PlaybackState.STATE_BUFFERING
    }

    /** Whether [pkg] has a media session now (so it needn't be woken). */
    fun hasSession(pkg: String): Boolean = controllerFor(pkg) != null

    private fun isPlaying(pkg: String): Boolean = controllerFor(pkg)?.playbackState?.state.let {
        it == PlaybackState.STATE_PLAYING || it == PlaybackState.STATE_BUFFERING
    }

    /** The car connected and HQ is about to start Car Songs: wake the app, answering no one. */
    fun wakeQuietly(pkg: String) = waker.wakeQuietly(pkg)

    /** HQ's wake and start-from-browse commands, which answer later; every other command goes to [handle]. */
    private fun later(command: com.headquarters.garth.car.media.MediaCommand, reply: (CommandResult) -> Unit): Boolean = when (command) {
        is com.headquarters.garth.car.media.MediaCommand.WakeApp -> {
            waker.wake(command.pkg, reply)
            true
        }
        is com.headquarters.garth.car.media.MediaCommand.StartFromBrowse -> {
            waker.start(command, reply)
            true
        }
        else -> false
    }

    /** The session behind what [read] last chose, to hand a command to. */
    private fun controllerFor(pkg: String): MediaController? = controllers.values.map { it.first }.firstOrNull { it.packageName == pkg }

    private fun info(c: MediaController, now: Long): SessionInfo {
        val meta = c.metadata
        val state = c.playbackState
        val duration = meta?.getLong(MediaMetadata.METADATA_KEY_DURATION)?.takeIf { it > 0 }
        val queue = c.queue.orEmpty().map { q ->
            QueueEntry(q.queueId, q.description.title?.toString().orEmpty(), q.description.subtitle?.toString())
        }
        return SessionInfo(
            pkg = c.packageName,
            app = label(c.packageName),
            title = meta?.getString(MediaMetadata.METADATA_KEY_TITLE) ?: meta?.getString(MediaMetadata.METADATA_KEY_DISPLAY_TITLE),
            artist = meta?.getString(MediaMetadata.METADATA_KEY_ARTIST) ?: meta?.getString(MediaMetadata.METADATA_KEY_ALBUM_ARTIST) ?: meta?.getString(MediaMetadata.METADATA_KEY_DISPLAY_SUBTITLE),
            album = meta?.getString(MediaMetadata.METADATA_KEY_ALBUM),
            durationMs = duration,
            playbackState = state?.state ?: PlaybackState.STATE_NONE,
            positionMs = state?.position ?: -1,
            speed = state?.playbackSpeed ?: 1f,
            updatedElapsedMs = state?.lastPositionUpdateTime ?: 0,
            actions = state?.actions ?: 0,
            queue = queue,
            activeQueueId = state?.activeQueueItemId?.takeIf { it != MediaSession.QueueItem.UNKNOWN_ID.toLong() },
            nowElapsedMs = now,
            diag = diag(c, state),
        )
    }

    /** What the session offers beyond the standard controls: see [SessionDiag]. Keys of extras only, never their values. */
    private fun diag(c: MediaController, state: PlaybackState?): SessionDiag {
        val custom = state?.customActions.orEmpty().map { it.action to it.name?.toString().orEmpty() }
        val extras = buildList {
            safeKeys { c.extras }.forEach { add(it) }
            safeKeys { state?.extras }.forEach { add("state:$it") }
        }
        val compat = compats[c.sessionToken]?.first
        val ready = try {
            compat?.isSessionReady == true
        } catch (_: RuntimeException) {
            false
        }
        val (shuffle, repeat) = if (compat != null && ready) {
            try {
                compat.shuffleMode to compat.repeatMode
            } catch (_: RuntimeException) {
                null to null
            }
        } else null to null
        return SessionDiag(
            actionBits = state?.actions ?: 0,
            customActions = custom,
            extras = extras,
            shuffleMode = shuffle,
            repeatMode = repeat,
            compat = when {
                compat == null -> compatTrouble[c.sessionToken] ?: "none"
                ready -> "ready"
                else -> "pending"
            },
        ).bounded()
    }

    private fun safeKeys(read: () -> Bundle?): List<String> = try {
        read()?.keySet()?.sorted().orEmpty()
    } catch (_: RuntimeException) {
        // a Bundle holding a class this app can't unparcel
        emptyList()
    }

    private fun label(pkg: String): String = labels.getOrPut(pkg) {
        try {
            val pm = context.packageManager
            pm.getApplicationLabel(pm.getApplicationInfo(pkg, 0)).toString()
        } catch (_: Exception) {
            // not visible to this app, or gone: a name from the package
            KNOWN[pkg] ?: pkg.substringAfterLast('.').replaceFirstChar { it.uppercase() }
        }
    }

    /** A command from Headquarters, on the main thread, against the session [read] would choose now. */
    private fun handle(command: com.headquarters.garth.car.media.MediaCommand): CommandResult {
        if (!access) return CommandResult.noSession("Notification access isn't granted on the phone")
        val reading = read()
        val session = reading.session
        val controller = session?.let { controllerFor(it.pkg) }
        val controls = controller?.transportControls
        val compat = controller?.let { compats[it.sessionToken]?.first }
        return MediaCommander.execute(
            command,
            session,
            controls?.let {
                object : MediaTransport {
                    override fun play() = it.play()
                    override fun pause() = it.pause()
                    override fun stop() = it.stop()
                    override fun skipToNext() = it.skipToNext()
                    override fun skipToPrevious() = it.skipToPrevious()
                    override fun seekTo(positionMs: Long) = it.seekTo(positionMs)
                    override fun skipToQueueItem(queueId: Long) = it.skipToQueueItem(queueId)
                    override fun setShuffle(on: Boolean) {
                        val mode = if (on) SHUFFLE_MODE_ALL else SHUFFLE_MODE_NONE
                        val before = session?.diag
                        // the AndroidX controller's own call when it has one (the same request, without a hand-written action name);
                        // else that custom action by hand
                        val via = if (compat != null) {
                            compat.transportControls.setShuffleMode(mode)
                            "MediaControllerCompat.setShuffleMode"
                        } else {
                            it.sendCustomAction(ACTION_SET_SHUFFLE_MODE, Bundle().apply { putInt(ARGUMENT_SHUFFLE_MODE, mode) })
                            "custom action $ACTION_SET_SHUFFLE_MODE"
                        }
                        CarTrace.line(
                            "media command setShuffle $mode to ${session?.pkg} via $via; before: actions 0x${java.lang.Long.toHexString(session?.actions ?: 0)}" +
                                ", shuffle ${before?.shuffleMode ?: "?"}, compat ${before?.compat ?: "none"}",
                        )
                        // what it reads a moment later: a mode that changes also reaches HQ in a report
                        main.postDelayed({
                            val after = try {
                                compat?.takeIf { c -> c.isSessionReady }?.shuffleMode
                            } catch (_: RuntimeException) {
                                null
                            }
                            CarTrace.line("media command setShuffle $mode: shuffle mode 1.5 s later ${after ?: "unreadable"}")
                        }, 1_500)
                    }
                }
            },
        )
    }

    companion object {
        private const val TAG = "GarthCar"
        private const val RECHECK_MILLIS = 60_000L

        // MediaSessionCompat's own custom action for setShuffleMode, which AndroidX and media3 sessions (the Jellyfin app's) turn
        // into their player's shuffle: the platform MediaController has no shuffle call, and this is what MediaControllerCompat sends
        private const val ACTION_SET_SHUFFLE_MODE = "android.support.v4.media.session.action.SET_SHUFFLE_MODE"
        private const val ARGUMENT_SHUFFLE_MODE = "android.support.v4.media.session.action.ARGUMENT_SHUFFLE_MODE"
        private const val SHUFFLE_MODE_NONE = 0
        private const val SHUFFLE_MODE_ALL = 1
        private val KNOWN = mapOf(
            "org.jellyfin.mobile" to "Jellyfin",
            "com.google.android.apps.youtube.music" to "YouTube Music",
            "com.google.android.youtube" to "YouTube",
            "com.amazon.mp3" to "Amazon Music",
            "com.apple.android.music" to "Apple Music",
        )

        /** Whether the operator has given this app Notification access, which is what lets it list media sessions. */
        fun accessGranted(context: Context): Boolean = context.packageName in NotificationManagerCompat.getEnabledListenerPackages(context)
    }
}
