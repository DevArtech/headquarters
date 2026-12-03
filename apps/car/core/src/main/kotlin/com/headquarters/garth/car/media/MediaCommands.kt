package com.headquarters.garth.car.media

import com.headquarters.garth.car.panels.Json
import com.headquarters.garth.car.panels.JsonException

/** What Headquarters may ask of the app that's playing. Nothing else comes in over this link. */
sealed class MediaCommand {
    abstract val id: String

    /** The package G.A.R.T.H. saw playing when it asked. If the phone has since moved to another app, the command is refused. */
    abstract val pkg: String?

    data class Play(override val id: String, override val pkg: String?) : MediaCommand()
    data class Pause(override val id: String, override val pkg: String?) : MediaCommand()
    data class PlayPause(override val id: String, override val pkg: String?) : MediaCommand()
    data class Stop(override val id: String, override val pkg: String?) : MediaCommand()
    data class Next(override val id: String, override val pkg: String?) : MediaCommand()
    data class Previous(override val id: String, override val pkg: String?) : MediaCommand()
    data class Seek(override val id: String, override val pkg: String?, val positionMs: Long) : MediaCommand()
    data class SkipToQueueItem(override val id: String, override val pkg: String?, val queueId: Long) : MediaCommand()

    /** Shuffle on (all songs) or off, as MediaControllerCompat's setShuffleMode would ask. */
    data class SetShuffle(override val id: String, override val pkg: String?, val on: Boolean) : MediaCommand()

    /**
     * Start [pkg] in the background, with no sound and nothing on screen: bind its MediaBrowserService until its media session
     * exists (car apps after 0.1.21). Only packages on [WakePolicy] are ever woken; the answer comes once the session is seen.
     */
    data class WakeApp(override val id: String, override val pkg: String) : MediaCommand()

    /**
     * Play [playlist] in [pkg] from its own browse tree, as Android Auto does when a song in a playlist is tapped: at [song] if
     * given, else (with [shuffle]) shuffle mode on and a random song, else (with [orFirst] or no song) the first. Needs no
     * Jellyfin server session. [pkg] must be on [WakePolicy].
     */
    data class StartFromBrowse(
        override val id: String,
        override val pkg: String,
        val playlist: String,
        val song: String?,
        val shuffle: Boolean,
        val orFirst: Boolean,
    ) : MediaCommand()

    companion object {
        /** The feature names the reports carry (MediaReport), so Headquarters knows this app takes the two commands above. */
        val FEATURES = listOf("wakeMediaApp", "startFromBrowse")

        /** Null for anything that isn't a well-formed command: it's dropped, never guessed at. */
        fun parse(data: String): MediaCommand? {
            val o = try {
                Json.parse(data) as? Map<*, *>
            } catch (_: JsonException) {
                null
            } ?: return null
            val id = (o["id"] as? String)?.takeIf { it.isNotEmpty() && it.length <= 64 } ?: return null
            val pkg = o["package"] as? String
            fun num(k: String) = (o[k] as? Double)?.takeIf { it.isFinite() && it >= 0 && it < 9e15 }?.toLong()
            return when (o["cmd"]) {
                "play" -> Play(id, pkg)
                "pause" -> Pause(id, pkg)
                "playPause" -> PlayPause(id, pkg)
                "stop" -> Stop(id, pkg)
                "next" -> Next(id, pkg)
                "previous" -> Previous(id, pkg)
                "seek" -> num("positionMs")?.let { Seek(id, pkg, it) }
                "skipToQueueItem" -> num("queueId")?.let { SkipToQueueItem(id, pkg, it) }
                "setShuffle" -> (o["on"] as? Boolean)?.let { SetShuffle(id, pkg, it) }
                "wakeMediaApp" -> pkg?.takeIf { it.isNotEmpty() }?.let { WakeApp(id, it) }
                "startFromBrowse" -> {
                    val p = pkg?.takeIf { it.isNotEmpty() } ?: return null
                    val list = (o["playlist"] as? String)?.trim()?.takeIf { it.isNotEmpty() && it.length <= 200 } ?: return null
                    val song = o["song"]?.let { (it as? String)?.trim()?.takeIf { s -> s.isNotEmpty() && s.length <= 200 } ?: return null }
                    val shuffle = o["shuffle"]?.let { it as? Boolean ?: return null } ?: false
                    val orFirst = o["orFirst"]?.let { it as? Boolean ?: return null } ?: false
                    StartFromBrowse(id, p, list, song, shuffle, orFirst)
                }
                else -> null
            }
        }
    }
}

/**
 * Which apps Headquarters may wake or start from their browse tree. Only the official Jellyfin app: waking any other package is
 * refused before anything is bound, whatever Headquarters asks.
 */
object WakePolicy {
    val ALLOWED = setOf("org.jellyfin.mobile")

    fun permits(pkg: String): Boolean = pkg in ALLOWED

    /** Why a wake or start is refused before anything is touched, or null when it may go ahead. */
    fun refusal(pkg: String, inCall: Boolean): CommandResult? = when {
        !permits(pkg) -> CommandResult.refused("$pkg isn't an app G.A.R.T.H. may wake")
        inCall -> CommandResult.refused("A phone call is on, so the music app wasn't woken")
        else -> null
    }
}

/** One child in a MediaBrowser tree, as far as picking a playlist and a song needs. */
data class BrowseNode(val mediaId: String, val title: String, val browsable: Boolean, val playable: Boolean)

/**
 * Picks the playlist and the song to play from a media app's browse tree, by title. The Jellyfin app has no "Playlists" node of
 * its own: the root lists the server's library views, and the playlists view lists every playlist (browsable, not playable);
 * a playlist lists its songs (playable), sorted by name. Matching ignores case, punctuation and spacing.
 */
object BrowsePick {
    fun norm(s: String): String = s.lowercase().replace(Regex("[^\\p{L}\\p{N}]+"), " ").trim()

    /** The playlist among [children] (one level of the tree): an exact title first, else the only one that starts with it. */
    fun playlist(children: List<BrowseNode>, name: String): BrowseNode? {
        val want = norm(name)
        val browsable = children.filter { it.browsable }
        browsable.firstOrNull { norm(it.title) == want }?.let { return it }
        return browsable.filter { norm(it.title).startsWith(want) }.singleOrNull()
    }

    /**
     * Which song to start: [song] (his words, perhaps with " by artist"); else a random one when [shuffle] ([random] gives 0 to 1);
     * else the first when [song] is null or [orFirst]. Null when [song] was asked for, isn't there, and [orFirst] is false.
     */
    fun song(children: List<BrowseNode>, song: String?, shuffle: Boolean, orFirst: Boolean, random: () -> Double): BrowseNode? {
        val playable = children.filter { it.playable }
        if (playable.isEmpty()) return null
        if (song != null) {
            val full = norm(song)
            val title = norm(song.substringBeforeLast(" by ", song))
            playable.firstOrNull { norm(it.title) == full }?.let { return it }
            playable.firstOrNull { norm(it.title) == title }?.let { return it }
            playable.filter { norm(it.title).startsWith(title) }.singleOrNull()?.let { return it }
            if (!orFirst && !shuffle) return null
        }
        if (shuffle) return playable[(random() * playable.size).toInt().coerceIn(0, playable.size - 1)]
        return playable.first()
    }
}

/** MediaController.getTransportControls(), as far as this app uses it. */
interface MediaTransport {
    fun play()
    fun pause()
    fun stop()
    fun skipToNext()
    fun skipToPrevious()
    fun seekTo(positionMs: Long)
    fun skipToQueueItem(queueId: Long)

    /** Shuffle mode on or off. Android's own controller has no call for it, so the Android side sends the AndroidX media custom action. */
    fun setShuffle(on: Boolean)
}

/** How a command ended, as POST /api/car/media/ack wants it. "done" means the app was sent the command, not that it did it. */
data class CommandResult(val result: String, val note: String? = null) {
    fun toJson(id: String): String {
        val note = note?.let { ",\"note\":\"" + it.take(160).replace("\\", "\\\\").replace("\"", "\\\"").replace(Regex("[\\u0000-\\u001f]"), " ") + "\"" } ?: ""
        return "{\"id\":\"${id.replace("\"", "")}\",\"result\":\"$result\"$note}"
    }

    companion object {
        val DONE = CommandResult("done")
        const val REFUSED = "refused"
        const val NO_SESSION = "no session"
        fun refused(note: String) = CommandResult(REFUSED, note)
        fun noSession(note: String = "No music app is playing or paused on the phone") = CommandResult(NO_SESSION, note)
    }
}

/** Runs a command on the session being reported, after checking it still makes sense. */
object MediaCommander {
    fun execute(command: MediaCommand, current: SessionInfo?, transport: MediaTransport?): CommandResult {
        // these two don't act on the session being reported: the reader runs them itself (PhoneMediaReader)
        if (command is MediaCommand.WakeApp || command is MediaCommand.StartFromBrowse) return CommandResult.refused("This phone can't wake or start music apps")
        if (current == null || transport == null) return CommandResult.noSession()
        if (command.pkg != null && command.pkg != current.pkg) {
            return CommandResult.refused("The phone is now playing ${current.app}, not the app G.A.R.T.H. was told about")
        }
        return try {
            when (command) {
                is MediaCommand.Play -> transport.play()
                is MediaCommand.Pause -> transport.pause()
                is MediaCommand.PlayPause ->
                    if (PlaybackStates.map(current.playbackState) == Playback.PLAYING) transport.pause() else transport.play()
                is MediaCommand.Stop -> transport.stop()
                is MediaCommand.Next -> transport.skipToNext()
                is MediaCommand.Previous -> transport.skipToPrevious()
                is MediaCommand.Seek -> {
                    val length = current.durationMs
                    if (length != null && length > 0 && command.positionMs >= length) return CommandResult.refused("That's past the end of the song")
                    transport.seekTo(command.positionMs)
                }
                is MediaCommand.SkipToQueueItem -> {
                    if (current.queue.isEmpty()) return CommandResult.refused("${current.app} shows no queue to jump in")
                    if (current.queue.none { it.id == command.queueId }) return CommandResult.refused("That song isn't in ${current.app}'s queue any more")
                    transport.skipToQueueItem(command.queueId)
                }
                is MediaCommand.SetShuffle -> transport.setShuffle(command.on)
                is MediaCommand.WakeApp, is MediaCommand.StartFromBrowse -> Unit
            }
            CommandResult.DONE
        } catch (e: RuntimeException) {
            // a session that died between choosing and asking, or an app that rejects the call
            CommandResult.refused("${current.app} didn't take the command")
        }
    }
}
