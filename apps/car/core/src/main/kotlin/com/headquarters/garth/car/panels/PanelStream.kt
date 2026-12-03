package com.headquarters.garth.car.panels

import com.headquarters.garth.car.voice.AnnouncementStream
import com.headquarters.garth.car.voice.CarLinkApi
import com.headquarters.garth.car.voice.HqException
import com.headquarters.garth.car.voice.TurnError
import kotlin.concurrent.thread

/**
 * Holds GET /api/car/panels open for the session, as [AnnouncementStream] does its own, reconnecting with backoff. Each frame
 * is the whole set, so a reconnect needs no replay and nothing can be shown twice. A frame that doesn't parse is skipped,
 * leaving what's on screen; a lost connection leaves it too, since the panels were G.A.R.T.H.'s last word.
 */
class PanelStream(
    private val api: () -> CarLinkApi?,
    private val deliver: (List<Panel>) -> Unit,
    private val spawn: (() -> Unit) -> Unit = { thread(name = "hq-panels", block = it) },
    private val pause: (Long) -> Unit = { Thread.sleep(it) },
) {
    @Volatile private var running = false
    @Volatile private var client: CarLinkApi? = null

    /** HQ's clock against the phone's, over the session's frames, for karaoke's anchor. */
    private val sync = ClockSync()

    fun start() {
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
                connection.panels { data ->
                    failures = 0
                    if (!running) return@panels false
                    if (data != null) PanelParser.parseSet(data, sync = sync)?.let(deliver)
                    true
                }
            } catch (e: HqException) {
                refused = e.error == TurnError.NOT_PAIRED
            }
            if (!running) return
            failures++
            pause(if (refused) NOT_PAIRED_MILLIS else AnnouncementStream.backoffMillis(failures))
        }
    }

    private companion object {
        const val NOT_PAIRED_MILLIS = 30_000L
    }
}
