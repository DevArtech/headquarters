package com.headquarters.garth.car.voice

import com.headquarters.garth.car.voice.VoiceState.*
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

private class Clock : Scheduler {
    private class Job(val at: Long, val task: () -> Unit) {
        var live = true
    }

    var now = 0L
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

private class Focus(var grant: Boolean = true) : AudioFocusGate {
    var held = false
    var onLost: () -> Unit = {}

    override fun acquire(onLost: () -> Unit): Boolean {
        this.onLost = onLost
        held = grant
        return grant
    }

    override fun release() {
        held = false
    }
}

private class Backend : TurnBackend {
    var listener: TurnListener? = null
    val cutOffs = mutableListOf<Boolean>()
    var cancels = 0

    override fun begin(listener: TurnListener, cutOff: Boolean) {
        this.listener = listener
        cutOffs += cutOff
    }

    override fun audio(pcm: ByteArray, length: Int) = Unit
    override fun audioEnded() = Unit
    override fun cancel() {
        cancels++
    }
}

private class Capture : VoiceCapture {
    var starts = 0

    override fun start(sink: CaptureSink) {
        starts++
    }

    override fun stop() = Unit
}

private class Audio(val text: String) : ReplyAudio

private class Player : ReplyPlayer {
    val played = mutableListOf<ReplyAudio>()
    var finish: (() -> Unit)? = null
    var fail: ((TurnError) -> Unit)? = null
    var stops = 0

    override fun play(reply: ReplyAudio, onFinished: () -> Unit, onFailed: (TurnError) -> Unit) {
        played += reply
        finish = onFinished
        fail = onFailed
    }

    override fun stop() {
        stops++
        finish = null
        fail = null
    }
}

private class Port : AnnouncementPort {
    val reports = mutableListOf<Pair<Long, AnnouncementOutcome>>()
    val shown = mutableListOf<Long>()
    var canShow = true
    var ready = true

    override fun prepare(text: String, onReady: (ReplyAudio?) -> Unit) = onReady(if (ready) Audio(text) else null)

    override fun report(id: Long, outcome: AnnouncementOutcome) {
        reports += id to outcome
    }

    override fun showOnCar(announcement: Announcement): Boolean {
        shown += announcement.id
        return canShow
    }
}

class AnnouncementsTest {
    private val clock = Clock()
    private val focus = Focus()
    private val backend = Backend()
    private val capture = Capture()
    private val player = Player()
    private val port = Port()
    private val c = VoiceController(
        capture, backend, player, SilentToneCues, focus, clock,
        announcements = port,
        clock = { clock.now },
    )

    private fun say(id: Long, text: String = "note $id", ttl: Long = 900_000) = c.announce(Announcement(id, text, clock.now + ttl))
    private fun playedTexts() = player.played.map { (it as Audio).text }

    private fun untilReplying() {
        c.talk()
        c.talk()
        backend.listener!!.onTranscript()
        backend.listener!!.onReply(FakeReply)
    }

    @Test
    fun `from rest it plays at once, with focus, shows as speaking, and is acknowledged`() {
        val seen = mutableListOf<VoiceState>()
        c.onStateChanged = { seen += it }
        say(1)
        assertEquals(SPEAKING, c.state)
        assertTrue(focus.held)
        assertEquals(listOf("note 1"), playedTexts())
        assertEquals(emptyList<Any>(), port.reports)
        player.finish!!()
        assertEquals(IDLE, c.state)
        assertFalse(focus.held)
        assertEquals(listOf(1L to AnnouncementOutcome.PLAYED), port.reports)
        assertEquals(listOf(SPEAKING, IDLE), seen)
        assertEquals("it started no turn", emptyList<Boolean>(), backend.cutOffs)
    }

    @Test
    fun `while listening it waits, and doesn't touch the turn`() {
        c.talk()
        say(1)
        clock.advance(60_000)
        assertEquals(LISTENING, c.state)
        assertEquals(emptyList<ReplyAudio>(), player.played)
        assertEquals(0, backend.cancels)
    }

    @Test
    fun `during a reply it waits, and plays a moment after the reply ends`() {
        untilReplying()
        val replyFinished = player.finish!!
        say(1)
        assertEquals(listOf<ReplyAudio>(FakeReply), player.played)
        replyFinished()
        assertEquals(IDLE, c.state)
        assertEquals("room to tap Talk and answer", listOf<ReplyAudio>(FakeReply), player.played)
        clock.advance(1_499)
        assertEquals(1, player.played.size)
        clock.advance(1)
        assertEquals(SPEAKING, c.state)
        assertEquals(2, player.played.size)
        assertEquals(0, backend.cancels)
    }

    @Test
    fun `a tap in that moment beats it, and it waits for that turn too`() {
        untilReplying()
        say(1)
        player.finish!!()
        clock.advance(500)
        c.talk()
        clock.advance(60_000)
        assertEquals(LISTENING, c.state)
        assertEquals(1, player.played.size)
    }

    @Test
    fun `several play one at a time, in order`() {
        say(1)
        say(2)
        say(3)
        assertEquals(listOf("note 1"), playedTexts())
        player.finish!!()
        clock.advance(1_500)
        assertEquals(listOf("note 1", "note 2"), playedTexts())
        player.finish!!()
        clock.advance(1_500)
        assertEquals(listOf("note 1", "note 2", "note 3"), playedTexts())
    }

    @Test
    fun `talk interrupts it and listens, reporting that and leaving the yes rule alone`() {
        say(1)
        c.talk()
        assertEquals(LISTENING, c.state)
        assertEquals(1, player.stops)
        assertEquals(1, capture.starts)
        assertTrue(focus.held)
        assertEquals(listOf(1L to AnnouncementOutcome.INTERRUPTED), port.reports)
        assertEquals("nothing of a turn's to cancel", 0, backend.cancels)
        assertEquals("not a reply cut short", listOf(false), backend.cutOffs)
    }

    @Test
    fun `an interrupted one isn't said again`() {
        say(1)
        c.talk()
        c.talk()
        backend.listener!!.onTranscript()
        backend.listener!!.onReply(FakeReply)
        player.finish!!()
        clock.advance(60_000)
        assertEquals(IDLE, c.state)
        assertEquals(listOf("note 1"), player.played.filterIsInstance<Audio>().map { it.text })
    }

    @Test
    fun `a reply cut short stays cut short across an announcement`() {
        untilReplying()
        c.talk() // tapped during the reply
        c.talk()
        backend.listener!!.onFailed(TurnError.NO_SPEECH)
        clock.advance(4_000)
        assertEquals(IDLE, c.state)
        say(1)
        player.finish!!()
        c.talk()
        assertEquals(listOf(false, true, true), backend.cutOffs)
    }

    @Test
    fun `leaving the screen doesn't stop one`() {
        say(1)
        c.panelHidden()
        assertEquals(SPEAKING, c.state)
        assertTrue(focus.held)
        assertEquals(0, player.stops)
        player.finish!!()
        assertEquals(listOf(1L to AnnouncementOutcome.PLAYED), port.reports)
    }

    @Test
    fun `gone stale while waiting, it goes unsaid and unacknowledged`() {
        c.talk()
        say(1, ttl = 5_000)
        say(2, ttl = 900_000)
        clock.advance(6_000)
        c.reset()
        clock.advance(1_500)
        assertEquals(listOf("note 2"), playedTexts())
        player.finish!!()
        assertEquals(listOf(2L to AnnouncementOutcome.PLAYED), port.reports)
    }

    @Test
    fun `focus refused, it tries again, and at last goes on the car's screen`() {
        focus.grant = false
        say(1)
        assertEquals(IDLE, c.state)
        assertEquals(emptyList<Long>(), port.shown)
        clock.advance(10_000)
        assertEquals(emptyList<Long>(), port.shown)
        focus.grant = false
        clock.advance(10_000)
        assertEquals(listOf(1L), port.shown)
        assertEquals("shown is not played", listOf(1L to AnnouncementOutcome.NOTIFIED), port.reports)
        assertEquals(emptyList<ReplyAudio>(), player.played)
    }

    @Test
    fun `focus refused and no notification possible, nothing is claimed`() {
        focus.grant = false
        port.canShow = false
        say(1)
        clock.advance(60_000)
        assertEquals(listOf(1L), port.shown)
        assertEquals(emptyList<Any>(), port.reports)
    }

    @Test
    fun `focus refused once, it plays on the retry`() {
        focus.grant = false
        say(1)
        focus.grant = true
        clock.advance(10_000)
        assertEquals(SPEAKING, c.state)
        assertEquals(listOf("note 1"), playedTexts())
    }

    @Test
    fun `losing focus partway puts it back to be said again, without a report or an error`() {
        say(1)
        focus.onLost()
        assertEquals(IDLE, c.state)
        assertEquals(1, player.stops)
        assertEquals(emptyList<Any>(), port.reports)
        clock.advance(10_000)
        assertEquals(SPEAKING, c.state)
        assertEquals(listOf("note 1", "note 1"), playedTexts())
    }

    @Test
    fun `a failed playback isn't an error for the operator, and is tried again`() {
        say(1)
        player.fail!!(TurnError.GENERIC)
        assertEquals(IDLE, c.state)
        assertFalse(focus.held)
        clock.advance(10_000)
        assertEquals(listOf("note 1", "note 1"), playedTexts())
    }

    @Test
    fun `a late callback from one that was interrupted does nothing`() {
        say(1)
        val late = player.finish!!
        c.talk()
        late()
        assertEquals(LISTENING, c.state)
        assertEquals(listOf(1L to AnnouncementOutcome.INTERRUPTED), port.reports)
    }

    @Test
    fun `shutting down acknowledges nothing, so the next session is still owed it`() {
        say(1)
        say(2)
        c.shutdown()
        assertEquals(IDLE, c.state)
        assertFalse(focus.held)
        assertEquals(emptyList<Any>(), port.reports)
        say(3)
        clock.advance(60_000)
        assertEquals(listOf("note 1"), playedTexts())
    }
}

private class LinkHq(val connections: ArrayDeque<((AnnouncementFrame?) -> Boolean) -> Unit>) : CarLinkApi {
    val sinces = mutableListOf<Long>()
    val acks = mutableListOf<Pair<Long, AnnouncementOutcome>>()
    val presences = mutableListOf<Boolean>()
    var ackFailures = ArrayDeque<TurnError>()
    var presenceFailures = ArrayDeque<TurnError>()
    var alives = 0
    var onExhausted: () -> Unit = {}

    override fun announcements(since: Long, onEvent: (AnnouncementFrame?) -> Boolean) {
        sinces += since
        val next = connections.removeFirstOrNull()
        if (next == null) {
            onExhausted()
            throw HqException(TurnError.HQ_UNREACHABLE)
        }
        next(onEvent)
    }

    override fun acknowledge(id: Long, outcome: AnnouncementOutcome) {
        ackFailures.removeFirstOrNull()?.let { throw HqException(it) }
        acks += id to outcome
    }

    override fun alive() {
        alives++
    }

    override fun presence(inCar: Boolean) {
        presenceFailures.removeFirstOrNull()?.let { throw HqException(it) }
        presences += inCar
    }

    override fun speech(text: String) = ByteArray(0)
    override fun abort() = Unit
}

class AnnouncementStreamTest {
    private fun frame(id: Long, ttl: Long = 1_000) = AnnouncementFrame(id, "note $id", ttl)

    private class Run(val hq: LinkHq, now: () -> Long = { 1_000 }) {
        val delivered = mutableListOf<Announcement>()
        val pauses = mutableListOf<Long>()
        lateinit var stream: AnnouncementStream

        init {
            stream = AnnouncementStream(
                api = { hq },
                deliver = { delivered += it },
                spawn = { it() },
                pause = { pauses += it },
                now = now,
            )
            hq.onExhausted = { stream.stop() }
        }
    }

    @Test
    fun `it reconnects from the last id, with a growing wait, and delivers each once`() {
        val hq = LinkHq(
            ArrayDeque(
                listOf(
                    { on: (AnnouncementFrame?) -> Boolean ->
                        on(frame(10))
                        on(frame(11))
                        throw HqException(TurnError.HQ_UNREACHABLE)
                    },
                    { on: (AnnouncementFrame?) -> Boolean ->
                        on(frame(11)) // a replay of what it already has
                        on(frame(12))
                        Unit
                    },
                ),
            ),
        )
        val run = Run(hq)
        run.stream.start()
        assertEquals(listOf(0L, 11L, 12L), hq.sinces)
        assertEquals(listOf(10L, 11L, 12L), run.delivered.map { it.id })
        assertEquals("a working connection starts the wait over", listOf(1_000L, 1_000L), run.pauses)
    }

    @Test
    fun `the wait grows to a limit while nothing gets through`() {
        assertEquals(listOf(1_000L, 2_000L, 4_000L, 8_000L, 16_000L, 30_000L, 30_000L), (1..7).map { AnnouncementStream.backoffMillis(it) })
    }

    @Test
    fun `the deadline comes from the time left, not HQ's clock`() {
        val hq = LinkHq(ArrayDeque(listOf({ on: (AnnouncementFrame?) -> Boolean -> on(frame(10, ttl = 5_000)); Unit })))
        val run = Run(hq)
        run.stream.start()
        assertEquals(6_000L, run.delivered.single().expiresAt)
    }

    @Test
    fun `it says it's alive on keep-alives, now and then, not on each`() {
        var now = 0L
        val hq = LinkHq(
            ArrayDeque(
                listOf(
                    { on: (AnnouncementFrame?) -> Boolean ->
                        repeat(8) {
                            now += 15_000
                            on(null)
                        }
                    },
                ),
            ),
        )
        Run(hq) { now }.stream.start()
        assertEquals(4, hq.alives)
    }

    @Test
    fun `not paired, it asks again slowly without touching HQ`() {
        val pauses = mutableListOf<Long>()
        lateinit var stream: AnnouncementStream
        stream = AnnouncementStream(
            api = { null },
            deliver = {},
            spawn = { it() },
            pause = {
                pauses += it
                stream.stop()
            },
        )
        stream.start()
        assertEquals(listOf(30_000L), pauses)
    }

    @Test
    fun `an acknowledgement survives a blip, and doesn't retry a refusal`() {
        val hq = LinkHq(ArrayDeque())
        val run = Run(hq)
        hq.ackFailures = ArrayDeque(listOf(TurnError.HQ_UNREACHABLE))
        run.stream.report(5, AnnouncementOutcome.PLAYED)
        assertEquals(listOf(5L to AnnouncementOutcome.PLAYED), hq.acks)

        hq.ackFailures = ArrayDeque(listOf(TurnError.NOT_PAIRED, TurnError.NOT_PAIRED))
        run.stream.report(6, AnnouncementOutcome.PLAYED)
        assertEquals(1, hq.ackFailures.size)
    }
}

class PresenceReporterTest {
    private val clock = Clock()
    private val hq = LinkHq(ArrayDeque())
    private val reporter = PresenceReporter({ hq }, clock, { it() }, { it() }, heartbeatMillis = 120_000, retryMillis = 30_000)

    @Test
    fun `it reports on change, and a heartbeat only in the car`() {
        reporter.changed(false)
        assertEquals(listOf(false), hq.presences)
        clock.advance(3_600_000)
        assertEquals("out of the car it uses nothing", listOf(false), hq.presences)

        reporter.changed(true)
        reporter.changed(true)
        assertEquals(listOf(false, true), hq.presences)
        clock.advance(240_000)
        assertEquals(listOf(false, true, true, true), hq.presences)

        reporter.changed(false)
        clock.advance(3_600_000)
        assertEquals(listOf(false, true, true, true, false), hq.presences)
    }

    @Test
    fun `in the car it keeps retrying, and leaving with no signal gives up, which HQ reads as not in the car`() {
        hq.presenceFailures = ArrayDeque(listOf(TurnError.HQ_UNREACHABLE, TurnError.HQ_UNREACHABLE))
        reporter.changed(true)
        assertEquals(emptyList<Boolean>(), hq.presences)
        clock.advance(60_000)
        assertEquals(listOf(true), hq.presences)

        hq.presences.clear()
        hq.presenceFailures = ArrayDeque(List(10) { TurnError.HQ_UNREACHABLE })
        reporter.changed(false)
        clock.advance(3_600_000)
        assertEquals(emptyList<Boolean>(), hq.presences)
        assertEquals("three tries, then silence", 7, hq.presenceFailures.size)
    }

    @Test
    fun `after stopping nothing more is sent`() {
        reporter.changed(true)
        reporter.stop()
        clock.advance(3_600_000)
        assertEquals(listOf(true), hq.presences)
    }
}

class TalkTapTest {
    private var now = 0L
    private var state = IDLE
    private var talks = 0
    private val gate = TalkTapGate({ now }, { state }, {
        talks++
        state = if (state == LISTENING) TRANSCRIBING else LISTENING
    })

    @Test
    fun `an expanding pane then the click for the same tap starts listening once, and keeps listening`() {
        gate.expanded()
        now += 200
        gate.tapped()
        assertEquals(1, talks)
        assertEquals(LISTENING, state)
    }

    @Test
    fun `the click then the expanding pane for the same tap starts listening once`() {
        gate.tapped()
        now += 200
        gate.expanded()
        assertEquals(1, talks)
        assertEquals(LISTENING, state)
    }

    @Test
    fun `a tap after the window is a real tap, and ends the listening`() {
        gate.expanded()
        now += 1_501
        gate.tapped()
        assertEquals(2, talks)
        assertEquals(TRANSCRIBING, state)
    }

    @Test
    fun `only the one click is swallowed`() {
        gate.expanded()
        now += 100
        gate.tapped()
        now += 100
        gate.tapped()
        assertEquals(2, talks)
    }

    @Test
    fun `two real clicks stay two taps`() {
        gate.tapped()
        now += 100
        gate.tapped()
        assertEquals(2, talks)
    }

    @Test
    fun `growing never starts anything over a reply or an error`() {
        for (busy in listOf(SPEAKING, THINKING, TRANSCRIBING, LISTENING, ERROR)) {
            state = busy
            now += 10_000
            gate.expanded()
            assertEquals(busy.name, 0, talks)
        }
    }

    private val pane = PaneGrowth({ now }).apply { shown() }

    private fun PaneGrowth.after(millis: Long, width: Int): Boolean {
        now += millis
        return grew(width)
    }

    @Test
    fun `tapping the small card opens it wide, with the app left running, and that counts`() {
        assertFalse(pane.after(0, CARD))
        assertTrue(pane.after(20_000, FULL))
    }

    @Test
    fun `the icon opening the app full size after it was last small never counts`() {
        assertFalse(pane.after(0, CARD))
        now += 2_000
        pane.hidden()
        now += 7_000
        pane.shown()
        assertFalse(pane.after(60, FULL))
    }

    @Test
    fun `sizes reported while the app is off the screen don't count, and don't carry over`() {
        pane.hidden()
        assertFalse(pane.after(1_000, CARD))
        assertFalse(pane.after(5_000, FULL))
        pane.shown()
        assertFalse(pane.after(5_000, FULL))
    }

    @Test
    fun `a host settling from small to full as the app opens doesn't count`() {
        assertFalse(pane.after(0, CARD))
        assertFalse(pane.after(30, FULL))
    }

    @Test
    fun `a size that only flickers narrow doesn't count when it comes back`() {
        assertFalse(pane.after(0, FULL))
        assertFalse(pane.after(5_000, CARD))
        assertFalse(pane.after(200, FULL))
    }

    @Test
    fun `the action strip coming and going changes only the height, so it never counts`() {
        assertFalse(pane.after(0, FULL))
        repeat(4) { assertFalse(pane.after(5_000, FULL)) }
    }

    @Test
    fun `shrinking isn't growing, and an unknown width loses nothing`() {
        assertFalse(pane.after(0, FULL))
        assertFalse(pane.after(5_000, CARD))
        assertFalse("the host doesn't know yet", pane.after(5_000, 0))
        assertTrue(pane.after(5_000, FULL))
    }

    /** The operator's real session, data/car-trace.jsonl lines 1 to 33: three runs in the card, the icon, back to the card, then a tap on it. */
    @Test
    fun `the car's real trace opens the mic once, on the card tap and not on the icon`() {
        var opened = 0
        val gate = TalkTapGate({ now }, { IDLE }, { opened++ })
        fun size(at: Long, width: Int) {
            now = at
            if (pane.grew(width)) gate.expanded()
        }
        fun started(at: Long) {
            now = at
            pane.shown()
        }
        fun stopped(at: Long) {
            now = at
            pane.hidden()
        }

        started(107_494); size(107_510, CARD); stopped(205_688)
        started(222_608); size(222_657, CARD); stopped(338_683)
        started(339_587); size(339_632, CARD); stopped(341_673)
        started(348_974); size(349_034, FULL)
        assertEquals("the icon opens the app without listening", 0, opened)
        size(349_060, FULL); size(351_145, CARD)
        assertEquals(0, opened)
        size(374_869, FULL)
        assertEquals("the card tap listens", 1, opened)
    }

    private companion object {
        const val CARD = 465
        const val FULL = 778
    }
}
