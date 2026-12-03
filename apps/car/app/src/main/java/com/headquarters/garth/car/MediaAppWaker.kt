package com.headquarters.garth.car

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.media.AudioManager
import android.media.browse.MediaBrowser
import android.media.session.MediaController
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import com.headquarters.garth.car.media.BrowseNode
import com.headquarters.garth.car.media.BrowsePick
import com.headquarters.garth.car.media.CommandResult
import com.headquarters.garth.car.media.MediaCommand
import com.headquarters.garth.car.media.WakePolicy

/**
 * Starts a music app that isn't running, in the background and silently, and can then start a playlist in it. Only apps on
 * [WakePolicy] (the official Jellyfin app).
 *
 * How: it binds the app's MediaBrowserService with [MediaBrowser], the same door Android Auto uses. Binding an exported service
 * is allowed from the background on every Android version, shows nothing and plays nothing; it creates the service, and the
 * Jellyfin app's `LibraryService` (a media3 MediaLibraryService) creates its media session in onCreate, signed in from the app's
 * own saved login without its WebView. Considered and not used: a media button sent to the app (Jellyfin declares no
 * MEDIA_BUTTON receiver, and AudioManager.dispatchMediaKeyEvent can't pick the app and would play whatever played last), and any
 * activity or notification (they put Jellyfin in front of him or need a tap).
 *
 * The connection is held, not dropped after a few seconds: while it's bound by this foreground service, the Jellyfin process
 * stays up and can play even if Android refuses its own foreground start from the background. It's let go once the app's
 * session has not been playing for [IDLE_RELEASE_MILLIS], or when the reader stops.
 *
 * Starting a playlist: the Jellyfin app plays nothing on a bare "play" with an empty player, and its server session belongs to
 * its WebView, which isn't running. So it browses the tree as Android Auto would (root, library views, the playlists view, the
 * playlist's songs) and asks the session to playFromMediaId a song: the app then queues the whole playlist from that song. For
 * a shuffle, shuffle mode goes on first (the app's player keeps it when new items are set) and a random song is started.
 *
 * Everything runs on the main thread.
 */
class MediaAppWaker(
    private val context: Context,
    /** Whether [pkg] has a media session in Android's list now. */
    private val hasSession: (String) -> Boolean,
    /** Whether [pkg]'s session is playing now. */
    private val playing: (String) -> Boolean,
) {
    private val main = Handler(Looper.getMainLooper())

    private inner class Held(val pkg: String, val browser: MediaBrowser) {
        var connected = false
        var failed: String? = null
        var lastPlayingAt = SystemClock.elapsedRealtime()
        val waiting = mutableListOf<(String?) -> Unit>()
    }

    private val held = HashMap<String, Held>()

    private val idleCheck = object : Runnable {
        override fun run() {
            val now = SystemClock.elapsedRealtime()
            for (h in held.values.toList()) {
                if (playing(h.pkg)) h.lastPlayingAt = now
                else if (now - h.lastPlayingAt > IDLE_RELEASE_MILLIS) release(h.pkg, "not playing for ${IDLE_RELEASE_MILLIS / 60_000} min")
            }
            if (held.isNotEmpty()) main.postDelayed(this, IDLE_CHECK_MILLIS)
        }
    }

    /** Car connected and HQ is about to start Car Songs: rouse the app, nothing to answer. */
    fun wakeQuietly(pkg: String) = wake(pkg) { r -> Log.i(TAG, "wake $pkg on connect: ${r.result} ${r.note ?: ""}") }

    /**
     * Wakes [pkg] and answers once its media session exists: "done" (with what proved it), or "refused" with why. If the first
     * bind hasn't connected in [REBIND_AFTER_MILLIS], it's dropped and made once more; the answer comes within [WAKE_MILLIS].
     */
    fun wake(pkg: String, reply: (CommandResult) -> Unit) {
        WakePolicy.refusal(pkg, inCall())?.let { return reply(it) }
        if (hasSession(pkg)) {
            CarTrace.line("media wake $pkg: a session exists already")
            return reply(CommandResult("done", "${label(pkg)} was already running"))
        }
        val began = SystemClock.elapsedRealtime()
        var rebound = false
        CarTrace.line("media wake $pkg: binding its MediaBrowserService")
        bind(pkg)?.let { return reply(CommandResult.refused(it)) }
        val poll = object : Runnable {
            override fun run() {
                val h = held[pkg]
                val waited = SystemClock.elapsedRealtime() - began
                val proof = when {
                    hasSession(pkg) -> "its media session is up"
                    h?.connected == true -> "its media service answered"
                    else -> null
                }
                if (proof != null) {
                    CarTrace.line("media wake $pkg: up after $waited ms ($proof)")
                    return reply(CommandResult("done", "${label(pkg)} started in the background: $proof"))
                }
                if (h?.failed != null && rebound || waited >= WAKE_MILLIS) {
                    val why = h?.failed ?: "its media service didn't answer in ${WAKE_MILLIS / 1000} s"
                    CarTrace.line("media wake $pkg: failed after $waited ms: $why")
                    release(pkg, "the wake failed")
                    return reply(CommandResult.refused("${label(pkg)} didn't start in the background: $why"))
                }
                if (!rebound && (h?.failed != null || waited >= REBIND_AFTER_MILLIS)) {
                    // the one step further: a fresh bind, in case the first went to a process that was dying
                    rebound = true
                    CarTrace.line("media wake $pkg: no answer after $waited ms (${h?.failed ?: "still connecting"}), binding again")
                    release(pkg, "rebinding")
                    bind(pkg)?.let { why ->
                        CarTrace.line("media wake $pkg: failed: $why")
                        return reply(CommandResult.refused(why))
                    }
                }
                main.postDelayed(this, POLL_MILLIS)
            }
        }
        main.postDelayed(poll, POLL_MILLIS)
    }

    /** Plays [c]'s playlist from the app's browse tree; answers "done" once playFromMediaId is sent, or "refused" with why. */
    fun start(c: MediaCommand.StartFromBrowse, reply: (CommandResult) -> Unit) {
        WakePolicy.refusal(c.pkg, inCall())?.let { return reply(it) }
        var answered = false
        val once: (CommandResult) -> Unit = { r ->
            if (!answered) {
                answered = true
                CarTrace.line("media start ${c.playlist}: ${r.result} ${r.note ?: ""}")
                reply(r)
            }
        }
        main.postDelayed({ once(CommandResult.refused("${label(c.pkg)} took too long to list ${c.playlist}")) }, START_MILLIS)
        connected(c.pkg) { why ->
            val h = held[c.pkg]
            if (why != null || h == null) return@connected once(CommandResult.refused(why ?: "${label(c.pkg)}'s media service isn't connected"))
            findPlaylist(h.browser, c.playlist) { list, trouble ->
                if (list == null) return@findPlaylist once(CommandResult.refused(trouble ?: "No playlist called ${c.playlist} in ${label(c.pkg)}"))
                children(h.browser, list.mediaId) { songs ->
                    if (answered) return@children
                    if (songs == null) return@children once(CommandResult.refused("${label(c.pkg)} wouldn't list the songs in ${list.title}"))
                    val pick = BrowsePick.song(songs, c.song, c.shuffle, c.orFirst) { Math.random() }
                        ?: return@children once(CommandResult.refused(if (c.song != null) "${c.song} isn't in ${list.title}" else "${list.title} has no songs"))
                    try {
                        val controller = MediaController(context, h.browser.sessionToken)
                        if (c.shuffle) {
                            controller.transportControls.sendCustomAction(ACTION_SET_SHUFFLE_MODE, Bundle().apply { putInt(ARGUMENT_SHUFFLE_MODE, SHUFFLE_MODE_ALL) })
                        }
                        controller.transportControls.playFromMediaId(pick.mediaId, null)
                        h.lastPlayingAt = SystemClock.elapsedRealtime()
                        once(CommandResult("done", "Started ${list.title} at ${pick.title}${if (c.shuffle) " with shuffle on" else ""}"))
                    } catch (e: RuntimeException) {
                        Log.w(TAG, "playFromMediaId refused", e)
                        once(CommandResult.refused("${label(c.pkg)} didn't take the request to play"))
                    }
                }
            }
        }
    }

    /** Lets every held app go: the reader is stopping. */
    fun releaseAll() {
        for (pkg in held.keys.toList()) release(pkg, "the reader stopped")
        main.removeCallbacks(idleCheck)
    }

    // ── the connection ──

    /** Binds [pkg]'s browser service unless it's held already. Returns why it can't, or null. */
    private fun bind(pkg: String): String? {
        held[pkg]?.let { if (it.failed != null) release(pkg, "it refused before") else return null }
        val service = try {
            context.packageManager.queryIntentServices(Intent(BROWSER_SERVICE).setPackage(pkg), 0).firstOrNull()?.serviceInfo
        } catch (e: RuntimeException) {
            null
        } ?: return "${label(pkg)} isn't installed, or has no media service this app can see"
        lateinit var h: Held
        val browser = MediaBrowser(context, ComponentName(service.packageName, service.name), object : MediaBrowser.ConnectionCallback() {
            override fun onConnected() {
                h.connected = true
                h.failed = null
                flush(h, null)
            }

            override fun onConnectionFailed() {
                // kept in [held] with its reason, so a waiting wake can say why; the next bind() replaces it
                h.connected = false
                h.failed = "its media service refused the connection (is the app signed in?)"
                flush(h, h.failed)
            }

            override fun onConnectionSuspended() {
                h.connected = false
                if (held[pkg] === h) held.remove(pkg) // the app's process died: the next request binds afresh
            }
        }, null)
        h = Held(pkg, browser)
        held[pkg] = h
        return try {
            browser.connect()
            if (held.size == 1) {
                main.removeCallbacks(idleCheck)
                main.postDelayed(idleCheck, IDLE_CHECK_MILLIS)
            }
            null
        } catch (e: RuntimeException) {
            held.remove(pkg)
            Log.w(TAG, "Couldn't bind $pkg", e)
            "Android wouldn't let this app connect to ${label(pkg)}"
        }
    }

    private fun flush(h: Held, why: String?) {
        val list = h.waiting.toList()
        h.waiting.clear()
        list.forEach { it(why) }
    }

    /** Calls [then] with null once [pkg] is connected (binding it if needed), or with why it couldn't be, within [CONNECT_MILLIS]. */
    private fun connected(pkg: String, then: (String?) -> Unit) {
        bind(pkg)?.let { return then(it) }
        val h = held[pkg] ?: return then("${label(pkg)}'s media service isn't connected")
        if (h.connected) return then(null)
        h.failed?.let { return then(it) }
        var done = false
        val once: (String?) -> Unit = { why -> if (!done) { done = true; then(why) } }
        h.waiting += once
        main.postDelayed({ once("${label(pkg)}'s media service didn't answer in ${CONNECT_MILLIS / 1000} s") }, CONNECT_MILLIS)
    }

    private fun release(pkg: String, why: String) {
        val h = held.remove(pkg) ?: return
        CarTrace.line("media wake $pkg: letting go ($why)")
        try {
            h.browser.disconnect()
        } catch (_: RuntimeException) {
            // already gone
        }
    }

    // ── browsing ──

    /** One level of the tree, or null on an error or after [LIST_MILLIS]. */
    private fun children(browser: MediaBrowser, parent: String, then: (List<BrowseNode>?) -> Unit) {
        var done = false
        lateinit var callback: MediaBrowser.SubscriptionCallback
        val once: (List<BrowseNode>?) -> Unit = { nodes ->
            if (!done) {
                done = true
                try {
                    browser.unsubscribe(parent, callback)
                } catch (_: RuntimeException) {
                    // not subscribed any more
                }
                then(nodes)
            }
        }
        callback = object : MediaBrowser.SubscriptionCallback() {
            override fun onChildrenLoaded(parentId: String, children: MutableList<MediaBrowser.MediaItem>) {
                once(children.mapNotNull { item ->
                    val id = item.mediaId ?: return@mapNotNull null
                    BrowseNode(id, item.description.title?.toString().orEmpty(), item.isBrowsable, item.isPlayable)
                })
            }

            override fun onError(parentId: String) = once(null)
        }
        try {
            browser.subscribe(parent, callback)
        } catch (e: RuntimeException) {
            return once(null)
        }
        main.postDelayed({ once(null) }, LIST_MILLIS)
    }

    /**
     * The playlist named [name]: among the root's children, else one level down (the Jellyfin app's playlists view lists every
     * playlist; its music libraries list Albums, Artists and so on, which don't match). At most [MAX_VIEWS] views are opened.
     */
    private fun findPlaylist(browser: MediaBrowser, name: String, then: (BrowseNode?, String?) -> Unit) {
        val root = try {
            browser.root
        } catch (e: RuntimeException) {
            return then(null, "the music app's browse tree isn't readable")
        }
        children(browser, root) { top ->
            if (top == null) return@children then(null, "the music app wouldn't list its library (is it signed in?)")
            BrowsePick.playlist(top, name)?.let { return@children then(it, null) }
            val views = top.filter { it.browsable }.take(MAX_VIEWS)
            fun next(i: Int) {
                if (i >= views.size) return then(null, null)
                children(browser, views[i].mediaId) { kids ->
                    val hit = kids?.let { BrowsePick.playlist(it, name) }
                    if (hit != null) then(hit, null) else next(i + 1)
                }
            }
            next(0)
        }
    }

    // ── small things ──

    private fun inCall(): Boolean {
        val mode = context.getSystemService(AudioManager::class.java)?.mode
        return mode == AudioManager.MODE_IN_CALL || mode == AudioManager.MODE_IN_COMMUNICATION || mode == AudioManager.MODE_RINGTONE
    }

    private fun label(pkg: String) = if (pkg == "org.jellyfin.mobile") "The Jellyfin app" else pkg

    companion object {
        private const val TAG = "GarthCar"
        private const val BROWSER_SERVICE = "android.media.browse.MediaBrowserService"
        private const val POLL_MILLIS = 250L
        const val REBIND_AFTER_MILLIS = 8_000L
        const val WAKE_MILLIS = 15_000L
        private const val CONNECT_MILLIS = 8_000L
        private const val LIST_MILLIS = 6_000L
        const val START_MILLIS = 14_000L
        private const val MAX_VIEWS = 6
        private const val IDLE_CHECK_MILLIS = 60_000L
        private const val IDLE_RELEASE_MILLIS = 10 * 60_000L

        // MediaSessionCompat's own custom action for setShuffleMode (as in PhoneMediaReader)
        private const val ACTION_SET_SHUFFLE_MODE = "android.support.v4.media.session.action.SET_SHUFFLE_MODE"
        private const val ARGUMENT_SHUFFLE_MODE = "android.support.v4.media.session.action.ARGUMENT_SHUFFLE_MODE"
        private const val SHUFFLE_MODE_ALL = 1
    }
}
