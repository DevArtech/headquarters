package com.headquarters.garth.car.media

import com.headquarters.garth.car.panels.Json
import com.headquarters.garth.car.voice.Cancellable
import com.headquarters.garth.car.voice.HqException
import com.headquarters.garth.car.voice.Scheduler
import com.headquarters.garth.car.voice.TurnError
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

private class Clock : Scheduler {
    private class Job(val at: Long, val task: () -> Unit) {
        var live = true
    }

    var now = 1_000L
    private val jobs = mutableListOf<Job>()

    override fun schedule(delayMillis: Long, task: () -> Unit): Cancellable {
        val job = Job(now + delayMillis, task)
        jobs += job
        return Cancellable { job.live = false }
    }

    fun advance(millis: Long) {
        val end = now + millis
        while (true) {
            val job = jobs.filter { it.live && it.at <= end }.minByOrNull { it.at } ?: break
            jobs -= job
            now = job.at
            job.task()
        }
        now = end
    }
}

private class FakeApi : MediaLinkApi {
    val reports = mutableListOf<Map<*, *>>()
    val acks = mutableListOf<Map<*, *>>()
    var needQueue = false
    var fail = false
    var frames = listOf<String?>()

    override fun mediaReport(json: String): Boolean {
        if (fail) throw HqException(TurnError.HQ_UNREACHABLE)
        reports += Json.parse(json) as Map<*, *>
        return needQueue.also { needQueue = false }
    }

    override fun mediaCommands(onEvent: (String?) -> Boolean) {
        for (f in frames) if (!onEvent(f)) return
    }

    override fun mediaAck(json: String) {
        acks += Json.parse(json) as Map<*, *>
    }

    override fun abort() = Unit
}

class MediaReporterTest {
    private val clock = Clock()
    private val api = FakeApi()
    private var access = true
    private var session: SessionInfo? = null
    private val queue = listOf(QueueEntry(1, "One"), QueueEntry(2, "Two"))

    private fun playing(position: Long = 0, state: Int = PlaybackStates.PLAYING, title: String = "Dracula", queue: List<QueueEntry> = this.queue) = SessionInfo(
        "org.jellyfin.mobile", "Jellyfin", title, "Tame Impala", "Currents", 200_000, state, position, 1f, clock.now, 0, queue, 1, clock.now,
    )

    private val reporter = MediaReporter(
        read = { MediaReporter.Reading(access, session?.let { it.copy(nowElapsedMs = clock.now) }) },
        api = { api },
        scheduler = clock,
        post = { it() },
        spawn = { it() },
        elapsed = { clock.now },
        epoch = { 1_700_000_000_000 + clock.now },
    )

    private fun session(i: Int) = api.reports[i]["session"] as Map<*, *>?

    @Test
    fun refreshSendsTheStateWithTheQueueAndHeartbeatsWithoutIt() {
        session = playing(position = 5_000)
        reporter.refresh()
        assertEquals(1, api.reports.size)
        assertEquals(2, (session(0)!!["queue"] as List<*>).size)
        assertEquals("playing", session(0)!!["playback"])
        clock.advance(15_100)
        assertEquals(2, api.reports.size)
        assertFalse(session(1)!!.containsKey("queue"))
        assertEquals(session(0)!!["queueKey"], session(1)!!["queueKey"])
        // the position moved on with the heartbeat
        assertTrue((session(1)!!["positionMs"] as Double) > 19_000.0)
        reporter.stop()
    }

    @Test
    fun pausedHeartbeatsAreSlower() {
        session = playing(state = PlaybackStates.PAUSED)
        reporter.refresh()
        clock.advance(44_000)
        assertEquals(1, api.reports.size)
        clock.advance(2_000)
        assertEquals(2, api.reports.size)
        reporter.stop()
    }

    @Test
    fun aBurstOfCallbacksIsOneReportCarryingTheLatest() {
        session = playing()
        reporter.refresh()
        session = playing(title = "Second")
        repeat(5) { reporter.changed() }
        assertEquals(1, api.reports.size)
        clock.advance(500)
        assertEquals(2, api.reports.size)
        assertEquals("Second", session(1)!!["title"])
        reporter.stop()
    }

    @Test
    fun callbacksWithNothingNewSendNothing() {
        session = playing()
        reporter.refresh()
        reporter.changed()
        clock.advance(300)
        assertEquals(1, api.reports.size)
        reporter.stop()
    }

    @Test
    fun aNewQueueIsSentAndHqCanAskForItAgain() {
        session = playing()
        reporter.refresh()
        session = playing(queue = listOf(QueueEntry(9, "New")))
        reporter.changed()
        clock.advance(500)
        assertEquals(1, (session(1)!!["queue"] as List<*>).size)
        api.needQueue = true
        clock.advance(15_100) // a heartbeat that HQ says it can't place
        assertEquals(3, api.reports.size)
        assertFalse(session(2)!!.containsKey("queue"))
        clock.advance(500) // so it's sent again, in full
        assertEquals(4, api.reports.size)
        assertEquals(1, (session(3)!!["queue"] as List<*>).size)
        reporter.stop()
    }

    @Test
    fun aFailedSendIsRetriedWithTheWholeThing() {
        session = playing()
        api.fail = true
        reporter.refresh()
        assertEquals(0, api.reports.size)
        api.fail = false
        clock.advance(20_100)
        assertEquals(1, api.reports.size)
        assertTrue(session(0)!!.containsKey("queue"))
        reporter.stop()
    }

    @Test
    fun withoutAccessItSaysSoOnceAndStaysQuiet() {
        access = false
        session = playing()
        reporter.refresh()
        assertEquals(false, api.reports[0]["access"])
        assertNull(session(0))
        clock.advance(300_000)
        assertEquals(1, api.reports.size)
        // access arrives
        access = true
        reporter.refresh()
        assertEquals(2, api.reports.size)
        assertEquals(true, api.reports[1]["access"])
        reporter.stop()
    }

    @Test
    fun noSessionIsReportedAsNoSession() {
        session = null
        reporter.refresh()
        assertEquals(true, api.reports[0]["access"])
        assertNull(session(0))
        reporter.stop()
    }
}

class MediaCommandStreamTest {
    private fun run(frames: List<String?>, current: SessionInfo?, transport: MediaTransport?): FakeApi {
        val api = FakeApi().apply { this.frames = frames }
        lateinit var stream: MediaCommandStream
        stream = MediaCommandStream(
            api = { api },
            handle = { MediaCommander.execute(it, current, transport) },
            post = { it() },
            spawn = { it() },
            pause = { stream.stop() },
        )
        stream.start()
        return api
    }

    private val jf = SessionInfo("org.jellyfin.mobile", "Jellyfin", "Dracula", "T", null, 200_000, PlaybackStates.PLAYING, 0, 1f, 0, 0, listOf(QueueEntry(7, "x")), 7, 0)

    private class Calls : MediaTransport {
        val log = mutableListOf<String>()
        override fun play() { log += "play" }
        override fun pause() { log += "pause" }
        override fun stop() { log += "stop" }
        override fun skipToNext() { log += "next" }
        override fun skipToPrevious() { log += "previous" }
        override fun seekTo(positionMs: Long) { log += "seek $positionMs" }
        override fun skipToQueueItem(queueId: Long) { log += "queue $queueId" }
        override fun setShuffle(on: Boolean) { log += "shuffle $on" }
    }

    @Test
    fun eachCommandIsRunAndAcknowledgedByItsId() {
        val t = Calls()
        val api = run(listOf(null, """{"id":"a","cmd":"pause"}""", """{"id":"b","cmd":"skipToQueueItem","queueId":7}"""), jf, t)
        assertEquals(listOf("pause", "queue 7"), t.log)
        assertEquals(listOf("a", "b"), api.acks.map { it["id"] })
        assertEquals(listOf("done", "done"), api.acks.map { it["result"] })
    }

    @Test
    fun withNoSessionTheAnswerSaysSo() {
        val api = run(listOf("""{"id":"a","cmd":"next"}"""), null, null)
        assertEquals("no session", api.acks.single()["result"])
    }

    @Test
    fun aWakeIsAnsweredLaterOnceAndOtherCommandsStillGoToHandle() {
        val api = FakeApi().apply {
            frames = listOf(
                """{"id":"w","cmd":"wakeMediaApp","package":"org.jellyfin.mobile"}""",
                """{"id":"p","cmd":"pause"}""",
            )
        }
        val replies = mutableListOf<(CommandResult) -> Unit>()
        val handled = mutableListOf<String>()
        lateinit var stream: MediaCommandStream
        stream = MediaCommandStream(
            api = { api },
            handle = { handled += it.id; CommandResult.DONE },
            post = { it() },
            spawn = { it() },
            pause = { stream.stop() },
            later = { c, reply -> (c is MediaCommand.WakeApp).also { took -> if (took) replies += reply } },
        )
        stream.start()
        assertEquals(listOf("p"), handled)
        assertEquals("the wake isn't answered until it's done", listOf("p"), api.acks.map { it["id"] })
        replies.single()(CommandResult("done", "up"))
        replies.single()(CommandResult.refused("again")) // a second answer is never sent
        assertEquals(listOf("p", "w"), api.acks.map { it["id"] })
        assertEquals("up", api.acks.last()["note"])
    }

    @Test
    fun garbageIsDroppedWithoutAnAnswerOrACrash() {
        val t = Calls()
        val api = run(listOf("garbage", """{"id":"a","cmd":"explode"}""", """{"cmd":"pause"}"""), jf, t)
        assertTrue(t.log.isEmpty())
        assertTrue(api.acks.isEmpty())
    }
}
