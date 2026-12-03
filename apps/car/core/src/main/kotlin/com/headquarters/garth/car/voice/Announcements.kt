package com.headquarters.garth.car.voice

import kotlin.concurrent.thread

/** How an announcement ended, as HQ's POST /api/car/announcements/ack wants it. */
enum class AnnouncementOutcome(val wire: String) {
    PLAYED("played"),
    INTERRUPTED("interrupted"),
    NOTIFIED("notified"),
}

/** A frame of GET /api/car/announcements. The time left, not a time of day, since this phone's clock needn't agree with HQ's. */
data class AnnouncementFrame(val id: Long, val text: String, val ttlMillis: Long)

/** Something G.A.R.T.H. chose to say unprompted. Words and nothing else: playing one never does anything. */
class Announcement(val id: Long, val text: String, val expiresAt: Long)

/** What the car app needs of Headquarters outside a turn. Every call blocks, and fails with [HqException]; [abort] ends any of them. */
interface CarLinkApi {
    /** Blocks until the stream ends. [onEvent] gets each frame, or null for a keep-alive, and returns false to stop reading. */
    fun announcements(since: Long, onEvent: (AnnouncementFrame?) -> Boolean)
    fun acknowledge(id: Long, outcome: AnnouncementOutcome)
    fun alive()
    fun presence(inCar: Boolean)

    /** POST /api/car/connected: the phone has just connected to Android Auto. HQ decides whether Car Songs starts. */
    fun connected(event: CarConnected): CarConnectedReply = CarConnectedReply(wake = false)

    /** What the car's host did, for working out what Android Auto does. Only lifecycle, sizes, taps and voice states. */
    fun trace(lines: List<String>) = Unit
    fun speech(text: String): ByteArray
    fun abort()

    /** GET /api/car/panels: blocks until the stream ends. [onEvent] gets each frame's data, or null for a keep-alive. */
    fun panels(onEvent: (String?) -> Boolean): Unit = throw HqException(TurnError.HQ_FAILED, "no panel stream")

    /** GET /api/car/image: the bytes of an image one of the car's panels shows. */
    fun image(ref: String): ByteArray = throw HqException(TurnError.HQ_FAILED, "no images")
}

/** What [VoiceController] needs for announcements besides the player. */
interface AnnouncementPort {
    /** Fetches the voice, so the music isn't paused for the download. [onReady] runs on the controller's thread, with null if it can't. */
    fun prepare(text: String, onReady: (ReplyAudio?) -> Unit)

    /** Tells Headquarters how it ended. Doesn't block. */
    fun report(id: Long, outcome: AnnouncementOutcome)

    /** Puts it on the car's screen instead, for when it can't be said. False if that couldn't be done either. */
    fun showOnCar(announcement: Announcement): Boolean
}

/**
 * Holds the stream of announcements open for as long as the session runs, reconnecting with backoff, and hands over each one
 * once. Ids only rise, so remembering the last one is what stops a replay playing twice; a new session starts at zero, and
 * Headquarters doesn't replay what was acknowledged.
 */
class AnnouncementStream(
    private val api: () -> CarLinkApi?,
    private val deliver: (Announcement) -> Unit,
    private val spawn: (() -> Unit) -> Unit = { thread(name = "hq-announcements", block = it) },
    private val pause: (Long) -> Unit = { Thread.sleep(it) },
    private val now: () -> Long = System::currentTimeMillis,
    private val aliveEveryMillis: Long = 30_000,
) {
    @Volatile private var running = false
    @Volatile private var client: CarLinkApi? = null
    private var since = 0L
    private var aliveAt = 0L

    fun start() {
        running = true
        spawn { loop() }
    }

    fun stop() {
        running = false
        client?.abort()
    }

    /** With a few tries: an acknowledgement lost to a blip would leave the turn after it not knowing what was said. */
    fun report(id: Long, outcome: AnnouncementOutcome) = spawn(
        report@{
            var attempt = 0
            while (attempt++ < ACK_TRIES) {
                try {
                    (api() ?: return@report).acknowledge(id, outcome)
                    return@report
                } catch (e: HqException) {
                    if (e.error != TurnError.HQ_UNREACHABLE) return@report
                    if (attempt < ACK_TRIES) pause(ACK_RETRY_MILLIS * attempt)
                }
            }
        },
    )

    private fun loop() {
        var failures = 0
        while (running) {
            val connection = api()
            if (connection == null) {
                pause(NOT_PAIRED_MILLIS)
                continue
            }
            client = connection
            var refused = false
            try {
                aliveAt = now()
                connection.announcements(since) { frame ->
                    failures = 0
                    if (!running) return@announcements false
                    if (frame == null) {
                        beat()
                        return@announcements true
                    }
                    if (frame.id > since) {
                        since = frame.id
                        deliver(Announcement(frame.id, frame.text, now() + frame.ttlMillis))
                    }
                    true
                }
            } catch (e: HqException) {
                refused = e.error == TurnError.NOT_PAIRED
            }
            if (!running) return
            failures++
            pause(if (refused) NOT_PAIRED_MILLIS else backoffMillis(failures))
        }
    }

    /** A keep-alive came, so tell Headquarters this end is alive too, now and then: it can't see a connection die in a tunnel. */
    private fun beat() {
        if (now() - aliveAt < aliveEveryMillis) return
        aliveAt = now()
        spawn {
            try {
                api()?.alive()
            } catch (_: HqException) {
                // the stream will show it if that's lasting
            }
        }
    }

    companion object {
        private const val NOT_PAIRED_MILLIS = 30_000L
        private const val MAX_BACKOFF_MILLIS = 30_000L
        private const val ACK_TRIES = 3
        private const val ACK_RETRY_MILLIS = 2_000L

        fun backoffMillis(failures: Int): Long = minOf(MAX_BACKOFF_MILLIS, 1_000L shl (failures - 1).coerceIn(0, 10))
    }
}

/**
 * Tells Headquarters whether the phone is on Android Auto: on each change, then a slow heartbeat only while in the car, so out
 * of the car it uses nothing. If reports stop, Headquarters counts it as not in the car, so a lost signal never causes a call.
 */
class PresenceReporter(
    private val api: () -> CarLinkApi?,
    private val scheduler: Scheduler,
    private val post: (() -> Unit) -> Unit,
    private val spawn: (() -> Unit) -> Unit = { thread(name = "hq-presence", block = it) },
    private val heartbeatMillis: Long = 120_000,
    private val retryMillis: Long = 30_000,
) {
    private var inCar: Boolean? = null
    private var timer: Cancellable? = null
    private var generation = 0
    private var stopped = false

    fun changed(now: Boolean) {
        if (now == inCar) return
        inCar = now
        send(0)
    }

    /** Say it again now: the app has just been paired, say. */
    fun refresh() = send(0)

    fun stop() {
        stopped = true
        timer?.cancel()
        timer = null
    }

    private fun send(failures: Int) {
        timer?.cancel()
        timer = null
        val value = inCar ?: return
        if (stopped) return
        val thisOne = ++generation
        spawn {
            val delivered = try {
                api()?.presence(value)
                true
            } catch (e: HqException) {
                e.error == TurnError.NOT_PAIRED // no use retrying until it's paired, which calls refresh()
            }
            post { if (thisOne == generation && !stopped) settled(value, delivered, failures) }
        }
    }

    private fun settled(value: Boolean, delivered: Boolean, failures: Int) {
        val next = when {
            delivered && value -> heartbeatMillis
            delivered -> return
            value -> retryMillis
            // leaving the car with no signal: a few tries, and after that HQ's own staleness covers it
            failures + 1 < OUT_OF_CAR_TRIES -> retryMillis
            else -> return
        }
        val nextFailures = if (delivered) 0 else failures + 1
        timer = scheduler.schedule(next) { send(nextFailures) }
    }

    private companion object {
        const val OUT_OF_CAR_TRIES = 3
    }
}

/**
 * Tells a tap on the dashboard's small card from opening the app with its icon. Google's docs don't mention the card, and no API
 * says how the app was opened, so this rests on what the operator's car did (data/car-trace.jsonl, 2026-11-04). The surface stays
 * whole-screen throughout; only the visible area changes. A card tap widens it with the app left running, while the launcher
 * stops the app, so an icon tap arrives as a fresh start already full size.
 *
 * Width alone, because the action strip coming and going changes only the height, and by as much as a card tap changes the area.
 */
class PaneGrowth(
    private val now: () -> Long,
    private val factor: Double = 1.3,
    private val settleMillis: Long = 1_000,
) {
    private var onScreen = false
    private var lastWidth = 0
    private var changedAt = 0L

    /** On screen again. The size before this says nothing: going by it is what made the icon open the mic. */
    fun shown() {
        onScreen = true
        lastWidth = 0
    }

    fun hidden() {
        onScreen = false
        lastWidth = 0
    }

    /**
     * Whether the card has just been opened. The narrower size must have lasted [settleMillis], so a host settling as the app
     * opens doesn't count. A width of zero is the host saying it doesn't know, and changes nothing.
     */
    fun grew(width: Int): Boolean {
        if (!onScreen || width <= 0) return false
        val grew = lastWidth > 0 && width >= lastWidth * factor && now() - changedAt >= settleMillis
        if (width != lastWidth) changedAt = now()
        lastWidth = width
        return grew
    }
}

/**
 * Talk's one entrance, so a single tap is a single start. A tap that expands the pane may reach the app as a growing surface, a
 * click, both, in either order. Without this, the second would be read as a second tap, and end the listening the first began.
 * Two real clicks are still two taps.
 */
class TalkTapGate(
    private val now: () -> Long,
    private val state: () -> VoiceState,
    private val talk: () -> Unit,
    private val windowMillis: Long = 1_500,
) {
    private var clickedAt: Long? = null
    private var expandedAt: Long? = null

    /** The orb or the Talk button. */
    fun tapped() {
        val expanded = expandedAt
        expandedAt = null
        if (expanded != null && now() - expanded <= windowMillis) return
        clickedAt = now()
        talk()
    }

    /** The pane grew. Starts listening only from rest: never over a reply, or an announcement, or what a click just began. */
    fun expanded() {
        val clicked = clickedAt
        if (clicked != null && now() - clicked <= windowMillis) return
        if (state() != VoiceState.IDLE) return
        expandedAt = now()
        talk()
    }
}
