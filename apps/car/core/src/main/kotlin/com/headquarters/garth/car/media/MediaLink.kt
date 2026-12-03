package com.headquarters.garth.car.media

import com.headquarters.garth.car.voice.Cancellable
import com.headquarters.garth.car.voice.HqException
import com.headquarters.garth.car.voice.Scheduler
import com.headquarters.garth.car.voice.TurnError
import kotlin.concurrent.thread

/** What the media link needs of Headquarters. Every call blocks and fails with [HqException]; [abort] ends any of them. */
interface MediaLinkApi {
    /** POST /api/car/media. True if Headquarters asks for the queue too, as it doesn't hold the one this was about. */
    fun mediaReport(json: String): Boolean

    /** GET /api/car/media/commands: blocks until the stream ends. [onEvent] gets each frame's data, or null for a keep-alive, and returns false to stop. */
    fun mediaCommands(onEvent: (String?) -> Boolean)

    /** POST /api/car/media/ack */
    fun mediaAck(json: String)

    fun abort()
}

/**
 * Decides when a reading is worth sending: the song, its state, its queue or what's playing changed, or the position isn't
 * where the last report said it would be (a seek). Apps update their playback state often with nothing new in it, and none
 * of that is sent.
 */
class MediaChange(private val seekToleranceMs: Long = 1_500) {
    private data class Signature(
        val access: Boolean,
        val pkg: String?,
        val title: String?,
        val artist: String?,
        val album: String?,
        val durationMs: Long?,
        val playback: Playback?,
        val queueKey: String?,
        val activeQueueId: Long?,
        val actions: Long?,
        val speed: Float?,
        /** A shuffle or repeat mode change, or new custom actions, are worth a report: HQ checks a shuffle by them. */
        val modes: Triple<Int?, Int?, List<Pair<String, String>>>?,
    )

    private var sig: Signature? = null
    private var position: Long? = null
    private var at = 0L

    private fun signature(info: SessionInfo?, access: Boolean) = Signature(
        access, info?.pkg, info?.title, info?.artist, info?.album, info?.durationMs,
        info?.let { PlaybackStates.map(it.playbackState) },
        info?.let { MediaReport.queueKey(it.queue, it.activeQueueId) },
        info?.activeQueueId, info?.actions, info?.speed,
        info?.diag?.let { Triple(it.shuffleMode, it.repeatMode, it.customActions) },
    )

    fun needsReport(info: SessionInfo?, access: Boolean): Boolean {
        val last = sig ?: return true
        if (signature(info, access) != last) return true
        val p = info?.positionNowMs() ?: return false
        val before = position ?: return false
        val expected = if (PlaybackStates.map(info.playbackState) == Playback.PLAYING) before + ((info.nowElapsedMs - at) * info.speed.toDouble()).toLong() else before
        return kotlin.math.abs(p - expected) > seekToleranceMs
    }

    fun sent(info: SessionInfo?, access: Boolean) {
        sig = signature(info, access)
        position = info?.positionNowMs()
        at = info?.nowElapsedMs ?: 0
    }

    /** A report that didn't get through: the next one is sent whatever it holds. */
    fun forget() {
        sig = null
    }
}

/**
 * Tells Headquarters what the phone is playing: on each real change after a short settle, and a heartbeat while it plays, so
 * Headquarters can tell a pause from a dead app. Starts nothing until [refresh], and sends nothing while Notification
 * access isn't granted except that fact, once and then slowly.
 *
 * All calls but [spawn]'s arrive on one thread (the main thread on Android). [read] reads the phone now and is called on it.
 */
class MediaReporter(
    private val read: () -> Reading,
    private val api: () -> MediaLinkApi?,
    private val scheduler: Scheduler,
    private val post: (() -> Unit) -> Unit,
    private val spawn: (() -> Unit) -> Unit = { thread(name = "hq-media", block = it) },
    private val elapsed: () -> Long,
    private val epoch: () -> Long = System::currentTimeMillis,
    private val settleMillis: Long = 250,
    private val playingBeatMillis: Long = 15_000,
    private val restingBeatMillis: Long = 45_000,
    private val retryMillis: Long = 20_000,
    private val minGapMillis: Long = 400,
) {
    /** What the phone looked like at one moment. */
    data class Reading(val access: Boolean, val session: SessionInfo?)

    private val change = MediaChange()
    private var settle: Cancellable? = null
    private var beat: Cancellable? = null
    private var sending = false
    private var again = false
    private var stopped = false
    private var lastSentElapsed: Long? = null
    private var rttMs: Long? = null
    private var queueWanted = true
    private var sentQueueKey: String? = null

    /** Something may have changed: a callback fired. Cheap when nothing real did. */
    fun changed() {
        if (stopped || settle != null) return
        settle = scheduler.schedule(settleMillis) {
            settle = null
            val r = read()
            if (change.needsReport(r.session, r.access)) send(r) else if (!sending && beat == null) scheduleBeat(r, true)
        }
    }

    /** Say it all again now: the app has been paired or access has just been granted. */
    fun refresh() {
        if (stopped) return
        change.forget()
        queueWanted = true
        send(read())
    }

    fun stop() {
        stopped = true
        settle?.cancel()
        beat?.cancel()
        settle = null
        beat = null
    }

    private fun scheduleBeat(r: Reading, ok: Boolean) {
        beat?.cancel()
        beat = null
        // without Notification access there's nothing to keep saying: access being granted later calls refresh()
        if (ok && !r.access) return
        val playing = r.session != null && PlaybackStates.map(r.session.playbackState) == Playback.PLAYING
        beat = scheduler.schedule(if (!ok) retryMillis else if (playing) playingBeatMillis else restingBeatMillis) {
            beat = null
            send(read())
        }
    }

    private fun send(r: Reading) {
        if (stopped) return
        if (sending) {
            again = true
            return
        }
        val gap = if (lastSentElapsed == null) 0L else lastSentElapsed!! + minGapMillis - elapsed()
        if (gap > 0) {
            // a burst of changes: one report soon, carrying the latest
            again = true
            if (settle == null) {
                settle = scheduler.schedule(gap) {
                    settle = null
                    again = false
                    send(read())
                }
            }
            return
        }
        sending = true
        beat?.cancel()
        beat = null
        lastSentElapsed = elapsed()
        val queueKey = r.session?.let { MediaReport.queueKey(it.queue, it.activeQueueId) }
        val withQueue = queueWanted || queueKey != sentQueueKey
        val json = MediaReport.toJson(r.session, r.access, epoch(), elapsed(), rttMs, withQueue)
        val began = elapsed()
        spawn {
            var needQueue = false
            val ok = try {
                needQueue = api()?.mediaReport(json) ?: false
                true
            } catch (e: HqException) {
                false
            }
            val took = elapsed() - began
            post {
                sending = false
                if (stopped) return@post
                if (ok) {
                    rttMs = took
                    change.sent(r.session, r.access)
                    if (withQueue) {
                        sentQueueKey = queueKey
                        queueWanted = false
                    }
                    if (needQueue) queueWanted = true
                } else {
                    change.forget()
                }
                if (again || needQueue) {
                    again = false
                    send(read())
                } else {
                    scheduleBeat(r, ok)
                }
            }
        }
    }
}

/**
 * Holds GET /api/car/media/commands open while the reader runs, reconnecting with backoff, and answers each command it's given.
 * [handle] runs on the main thread; its answer goes back to Headquarters on a worker.
 */
class MediaCommandStream(
    private val api: () -> MediaLinkApi?,
    private val handle: (MediaCommand) -> CommandResult,
    private val post: (() -> Unit) -> Unit,
    private val spawn: (() -> Unit) -> Unit = { thread(name = "hq-media-commands", block = it) },
    private val pause: (Long) -> Unit = { Thread.sleep(it) },
    /**
     * For a command that takes a while (a wake, a start from the browse tree): returns true if it took the command and will call
     * the reply once, later, on any thread. False hands it to [handle]. Runs on the main thread like [handle].
     */
    private val later: (MediaCommand, (CommandResult) -> Unit) -> Boolean = { _, _ -> false },
) {
    @Volatile private var running = false
    @Volatile private var client: MediaLinkApi? = null

    fun start() {
        if (running) return
        running = true
        spawn { loop() }
    }

    fun stop() {
        running = false
        client?.abort()
    }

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
                connection.mediaCommands { frame ->
                    failures = 0
                    if (!running) return@mediaCommands false
                    if (frame != null) run(frame, connection)
                    true
                }
            } catch (e: HqException) {
                refused = e.error == TurnError.NOT_PAIRED
            }
            if (!running) return
            failures++
            pause(if (refused) NOT_PAIRED_MILLIS else minOf(MAX_BACKOFF_MILLIS, 1_000L shl (failures - 1).coerceIn(0, 10)))
        }
    }

    private fun run(frame: String, connection: MediaLinkApi) {
        val command = MediaCommand.parse(frame) ?: return
        post {
            if (!running) return@post ack(connection, command, CommandResult.noSession("The phone's media link was shutting down"))
            var answered = false
            val took = later(command) { r ->
                if (!answered) {
                    answered = true
                    ack(connection, command, r)
                }
            }
            if (!took) ack(connection, command, handle(command))
        }
    }

    private fun ack(connection: MediaLinkApi, command: MediaCommand, result: CommandResult) {
        spawn {
            try {
                connection.mediaAck(result.toJson(command.id))
            } catch (_: HqException) {
                // Headquarters gives up on an unanswered command by itself
            }
        }
    }

    private companion object {
        const val NOT_PAIRED_MILLIS = 30_000L
        const val MAX_BACKOFF_MILLIS = 30_000L
    }
}
