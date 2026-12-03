package com.headquarters.garth.car.media

/**
 * What the phone's media sessions say is playing, in the form Headquarters wants it. Pure Kotlin: the Android side
 * (PhoneMediaReader) reads MediaSessionManager and fills these in; everything decided here is testable without a phone.
 *
 * Only a media session's own metadata, playback state and queue titles are ever read. No notification is read or forwarded,
 * and no audio. See docs/jellyfin.md for exactly what is sent.
 */
enum class Playback(val wire: String) {
    PLAYING("playing"),
    PAUSED("paused"),
    BUFFERING("buffering"),
    STOPPED("stopped"),
}

/** android.media.session.PlaybackState's constants, which are API-stable, so this needs no Android classes. */
object PlaybackStates {
    const val NONE = 0
    const val STOPPED = 1
    const val PAUSED = 2
    const val PLAYING = 3
    const val FAST_FORWARDING = 4
    const val REWINDING = 5
    const val BUFFERING = 6
    const val ERROR = 7
    const val CONNECTING = 8
    const val SKIPPING_TO_PREVIOUS = 9
    const val SKIPPING_TO_NEXT = 10
    const val SKIPPING_TO_QUEUE_ITEM = 11

    /** Winding counts as playing (the position moves); skipping and connecting as buffering; nothing or an error as stopped. */
    fun map(state: Int): Playback = when (state) {
        PLAYING, FAST_FORWARDING, REWINDING -> Playback.PLAYING
        PAUSED -> Playback.PAUSED
        BUFFERING, CONNECTING, SKIPPING_TO_PREVIOUS, SKIPPING_TO_NEXT, SKIPPING_TO_QUEUE_ITEM -> Playback.BUFFERING
        else -> Playback.STOPPED
    }
}

/** PlaybackState.getActions() bits, and the names HQ is told. */
object MediaActions {
    private const val STOP = 1L
    private const val PAUSE = 2L
    private const val PLAY = 4L
    private const val SKIP_TO_PREVIOUS = 16L
    private const val SKIP_TO_NEXT = 32L
    private const val SEEK_TO = 256L
    private const val PLAY_PAUSE = 512L
    private const val SKIP_TO_QUEUE_ITEM = 4096L

    /** PlaybackStateCompat.ACTION_SET_SHUFFLE_MODE: an AndroidX (and media3) session sets it when it takes a shuffle mode. */
    private const val SET_SHUFFLE_MODE = 1L shl 21

    fun names(bits: Long): List<String> = buildList {
        if (bits and PLAY != 0L) add("play")
        if (bits and PAUSE != 0L) add("pause")
        if (bits and PLAY_PAUSE != 0L) add("playPause")
        if (bits and STOP != 0L) add("stop")
        if (bits and SKIP_TO_NEXT != 0L) add("next")
        if (bits and SKIP_TO_PREVIOUS != 0L) add("previous")
        if (bits and SEEK_TO != 0L) add("seek")
        if (bits and SKIP_TO_QUEUE_ITEM != 0L) add("skipToQueueItem")
        if (bits and SET_SHUFFLE_MODE != 0L) add("setShuffle")
    }
}

/**
 * What a session offers beyond the standard controls, for working out what request an app really takes (shuffle in the Jellyfin
 * app, first): PlaybackState custom actions (id and label), the raw actions bits, the extras' keys (never their values), and the
 * shuffle and repeat modes as MediaControllerCompat reads them (-1 or null when the session hasn't said). No song data.
 */
data class SessionDiag(
    val actionBits: Long,
    val customActions: List<Pair<String, String>> = emptyList(),
    val extras: List<String> = emptyList(),
    val shuffleMode: Int? = null,
    val repeatMode: Int? = null,
    /** How far the AndroidX controller got: "ready" (modes readable), "pending", or why it isn't there. */
    val compat: String? = null,
) {
    /** Bounded: at most [MAX_ITEMS] actions and keys, each cut to a short length. */
    fun bounded() = copy(
        customActions = customActions.take(MAX_ITEMS).map { (a, n) -> a.take(120) to n.take(60) },
        extras = extras.take(MAX_ITEMS).map { it.take(120) },
        compat = compat?.take(80),
    )

    /** One line for the car trace. */
    fun traceLine(pkg: String): String {
        val b = bounded()
        val custom = if (b.customActions.isEmpty()) "none" else b.customActions.joinToString(", ") { (a, n) -> if (n.isEmpty()) a else "$a ($n)" }
        return "media session $pkg: actions 0x${java.lang.Long.toHexString(actionBits)} [${MediaActions.names(actionBits).joinToString(",")}]" +
            "; custom $custom; extras [${b.extras.joinToString(",")}]; shuffle ${shuffleMode ?: "?"}; repeat ${repeatMode ?: "?"}; compat ${compat ?: "none"}"
    }

    companion object {
        const val MAX_ITEMS = 20
    }
}

/** One entry of a session's queue: its queue id (what skipToQueueItem takes), its title and its subtitle (usually the artist). */
data class QueueEntry(val id: Long, val title: String, val subtitle: String? = null)

/** One media session as the Android side read it, at [nowElapsedMs] (SystemClock.elapsedRealtime). */
data class SessionInfo(
    val pkg: String,
    val app: String,
    val title: String?,
    val artist: String?,
    val album: String?,
    /** Null when the app doesn't say (Android's -1 or 0). */
    val durationMs: Long?,
    /** PlaybackState.getState(), or [PlaybackStates.NONE] if the session has no state. */
    val playbackState: Int,
    /** PlaybackState.getPosition() as last updated; negative if unknown. */
    val positionMs: Long,
    val speed: Float,
    /** PlaybackState.getLastPositionUpdateTime(): elapsedRealtime when [positionMs] was true; 0 if unknown. */
    val updatedElapsedMs: Long,
    val actions: Long = 0,
    val queue: List<QueueEntry> = emptyList(),
    /** PlaybackState.getActiveQueueItemId(), or null (Android's -1). */
    val activeQueueId: Long? = null,
    val nowElapsedMs: Long,
    val diag: SessionDiag? = null,
)

/** The position at [SessionInfo.nowElapsedMs]: the last one moved on by the time since, at the playback speed, while it plays. */
fun SessionInfo.positionNowMs(): Long? {
    if (positionMs < 0) return null
    val playing = PlaybackStates.map(playbackState) == Playback.PLAYING
    var p = positionMs
    if (playing && updatedElapsedMs > 0 && nowElapsedMs >= updatedElapsedMs) p += ((nowElapsedMs - updatedElapsedMs) * speed.toDouble()).toLong()
    if (durationMs != null && durationMs > 0) p = minOf(p, durationMs)
    return maxOf(0L, p)
}

/**
 * The car trace's line for a change of a session's play state: the state name, the song, the position of a session that is not
 * playing (the moment a song ended, say), and the queue's size and active item, with the shuffle and repeat modes. A playing
 * position changes every second and is left out, so the line (and its [stateTraceKey]) only changes when something happened.
 */
fun SessionInfo.stateTraceKey(): String {
    val playing = PlaybackStates.map(playbackState) == Playback.PLAYING
    val at = if (playing) "" else "${positionNowMs()?.div(1000) ?: "?"}s"
    return "$playbackState|$title|$at|${queue.size}|${activeQueueId ?: ""}|${diag?.shuffleMode ?: "?"}|${diag?.repeatMode ?: "?"}"
}

fun SessionInfo.stateTraceLine(): String {
    val name = when (playbackState) {
        PlaybackStates.NONE -> "none"
        PlaybackStates.STOPPED -> "stopped"
        PlaybackStates.PAUSED -> "paused"
        PlaybackStates.PLAYING -> "playing"
        PlaybackStates.BUFFERING -> "buffering"
        PlaybackStates.ERROR -> "error"
        PlaybackStates.CONNECTING -> "connecting"
        PlaybackStates.SKIPPING_TO_NEXT -> "skipping to next"
        PlaybackStates.SKIPPING_TO_PREVIOUS -> "skipping to previous"
        PlaybackStates.SKIPPING_TO_QUEUE_ITEM -> "skipping to queue item"
        else -> "state $playbackState"
    }
    val playing = PlaybackStates.map(playbackState) == Playback.PLAYING
    val pos = positionNowMs()?.let { "${it / 1000}s" } ?: "?"
    val length = durationMs?.takeIf { it > 0 }?.let { "${it / 1000}s" } ?: "?"
    val at = queue.indexOfFirst { it.id == activeQueueId }
    return "media state $pkg: $name \"${title.orEmpty().take(60)}\"" + (if (playing) "" else " at $pos of $length") +
        "; queue ${queue.size} items, active ${if (at >= 0) "#${at + 1}" else "none"}; shuffle ${diag?.shuffleMode ?: "?"}; repeat ${diag?.repeatMode ?: "?"}"
}

/** What decides which app to report, and which to leave alone. Spotify is read from its own API by HQ, and this app's own sessions are never reported. */
class MediaPolicy(private val deny: Set<String>, private val allow: Set<String> = emptySet()) {
    /** An empty allow list allows every package not denied; a non-empty one allows only its members. */
    fun permits(pkg: String): Boolean = pkg !in deny && (allow.isEmpty() || pkg in allow)

    companion object {
        /** Spotify's two apps: HQ reads Spotify through its API already. Add a package here to leave an app alone. */
        val DEFAULT_DENY = setOf("com.spotify.music", "com.spotify.lite")

        fun default(ownPackage: String) = MediaPolicy(DEFAULT_DENY + ownPackage)
    }
}

/**
 * Which session to report, from [SessionInfo]s listed most recently active first, as MediaSessionManager.getActiveSessions
 * lists them. The one that plays wins; else the one that played last if it's still there; else the most recently active that
 * has something loaded. Remembers what played last, so pausing doesn't swap to another app.
 */
class SessionChooser(private val policy: MediaPolicy) {
    private var lastPlaying: String? = null

    fun choose(sessions: List<SessionInfo>): SessionInfo? {
        val usable = sessions.filter { policy.permits(it.pkg) && hasSomething(it) }
        val playing = usable.firstOrNull { PlaybackStates.map(it.playbackState) == Playback.PLAYING }
            ?: usable.firstOrNull { PlaybackStates.map(it.playbackState) == Playback.BUFFERING }
        if (playing != null) {
            lastPlaying = playing.pkg
            return playing
        }
        return usable.firstOrNull { it.pkg == lastPlaying } ?: usable.firstOrNull()
    }

    private fun hasSomething(s: SessionInfo) = !s.title.isNullOrBlank() || s.queue.isNotEmpty() || s.playbackState != PlaybackStates.NONE
}
