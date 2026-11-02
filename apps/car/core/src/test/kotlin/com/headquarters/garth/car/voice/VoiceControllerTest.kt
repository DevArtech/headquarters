package com.headquarters.garth.car.voice

import com.headquarters.garth.car.voice.VoiceState.*
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** A clock the test moves by hand. */
private class ManualScheduler : Scheduler {
    private class Job(val at: Long, val task: () -> Unit) {
        var live = true
    }

    private var now = 0L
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

private class RecordingFocus(var grant: Boolean = true) : AudioFocusGate {
    var held = false
    var acquires = 0
    var onLost: () -> Unit = {}

    override fun acquire(onLost: () -> Unit): Boolean {
        acquires++
        this.onLost = onLost
        held = grant
        return grant
    }

    override fun release() {
        held = false
    }
}

private class RecordingCues : ToneCues {
    val played = mutableListOf<String>()

    override fun listeningStarted() {
        played += "start"
    }

    override fun listeningStopped() {
        played += "stop"
    }
}

class VoiceControllerTest {
    private val scheduler = ManualScheduler()
    private val focus = RecordingFocus()
    private val cues = RecordingCues()

    private fun controller(failEveryNthTurn: Int = 0) = VoiceController(
        capture = FakeVoiceCapture(scheduler, listenMillis = 3_000),
        backend = FakeTurnBackend(scheduler, 1_000, 2_000, failEveryNthTurn),
        player = FakeReplyPlayer(scheduler, speakMillis = 3_000),
        cues = cues,
        focus = focus,
        scheduler = scheduler,
        errorHoldMillis = 4_000,
    )

    @Test
    fun `talk runs a whole turn on the timers and reports each state once`() {
        val c = controller()
        val seen = mutableListOf<VoiceState>()
        c.onStateChanged = { seen += it }

        c.talk()
        scheduler.advance(3_000 + 1_000 + 2_000 + 3_000)

        assertEquals(listOf(LISTENING, TRANSCRIBING, THINKING, SPEAKING, IDLE), seen)
    }

    @Test
    fun `tones mark the start and end of listening only`() {
        val c = controller()
        c.talk()
        assertEquals(listOf("start"), cues.played)
        scheduler.advance(3_000)
        assertEquals(listOf("start", "stop"), cues.played)
        scheduler.advance(10_000)
        assertEquals(listOf("start", "stop"), cues.played)
    }

    @Test
    fun `tapping talk while listening ends listening early and the timer does not fire twice`() {
        val c = controller()
        c.talk()
        scheduler.advance(500)
        c.talk()
        assertEquals(TRANSCRIBING, c.state)
        assertEquals(listOf("start", "stop"), cues.played)
        scheduler.advance(1_000)
        assertEquals(THINKING, c.state)
        assertEquals(listOf("start", "stop"), cues.played)
    }

    @Test
    fun `focus is held for the turn and released at idle`() {
        val c = controller()
        c.talk()
        assertTrue(focus.held)
        scheduler.advance(8_999)
        assertEquals(SPEAKING, c.state)
        assertTrue(focus.held)
        scheduler.advance(1)
        assertEquals(IDLE, c.state)
        assertFalse(focus.held)
    }

    @Test
    fun `refused focus shows the error and never starts listening`() {
        focus.grant = false
        val c = controller()
        c.talk()
        assertEquals(ERROR, c.state)
        assertEquals(emptyList<String>(), cues.played)
        scheduler.advance(4_000)
        assertEquals(IDLE, c.state)
    }

    @Test
    fun `losing focus while listening stops the turn and the old timers stay dead`() {
        val c = controller()
        c.talk()
        scheduler.advance(1_000)
        focus.onLost()
        assertEquals(ERROR, c.state)
        assertEquals(listOf("start", "stop"), cues.played)
        scheduler.advance(4_000)
        assertEquals(IDLE, c.state)
        scheduler.advance(60_000)
        assertEquals(IDLE, c.state)
    }

    @Test
    fun `a failing turn shows the error then returns to idle without focus`() {
        val c = controller(failEveryNthTurn = 1)
        c.talk()
        scheduler.advance(3_000 + 1_000 + 2_000)
        assertEquals(ERROR, c.state)
        assertFalse(focus.held)
        scheduler.advance(4_000)
        assertEquals(IDLE, c.state)
    }

    @Test
    fun `only every nth turn fails`() {
        val c = controller(failEveryNthTurn = 2)
        c.talk()
        scheduler.advance(9_000)
        assertEquals(IDLE, c.state)
        c.talk()
        scheduler.advance(6_000)
        assertEquals(ERROR, c.state)
    }

    @Test
    fun `talk during thinking restarts listening and the old reply never arrives`() {
        val c = controller()
        c.talk()
        scheduler.advance(3_000 + 1_000)
        assertEquals(THINKING, c.state)
        c.talk()
        assertEquals(LISTENING, c.state)
        assertEquals(1, focus.acquires)
        scheduler.advance(2_000)
        assertEquals(LISTENING, c.state)
    }

    @Test
    fun `talk during speaking cuts the reply off and keeps focus`() {
        val c = controller()
        c.talk()
        scheduler.advance(3_000 + 1_000 + 2_000 + 1_000)
        assertEquals(SPEAKING, c.state)
        c.talk()
        assertEquals(LISTENING, c.state)
        assertTrue(focus.held)
        scheduler.advance(2_000)
        assertEquals(LISTENING, c.state)
    }

    @Test
    fun `talk during the error starts a fresh turn and the old error timer is dead`() {
        val c = controller(failEveryNthTurn = 1)
        c.talk()
        scheduler.advance(6_000)
        assertEquals(ERROR, c.state)
        c.talk()
        assertEquals(LISTENING, c.state)
        assertTrue(focus.held)
        scheduler.advance(2_000)
        assertEquals(LISTENING, c.state)
    }

    @Test
    fun `a stale callback from an abandoned turn is ignored`() {
        var stale: TurnListener? = null
        val backend = object : TurnBackend {
            override fun begin(listener: TurnListener) {
                stale = stale ?: listener
            }
            override fun audio(pcm: ByteArray, length: Int) = Unit
            override fun audioEnded() = Unit
            override fun cancel() = Unit
        }
        val c = VoiceController(
            FakeVoiceCapture(scheduler), backend, FakeReplyPlayer(scheduler), cues, focus, scheduler,
        )
        c.talk()
        c.talk()
        assertEquals(TRANSCRIBING, c.state)
        c.talk()
        assertEquals(LISTENING, c.state)

        stale!!.onTranscript()
        stale!!.onReply(FakeReply)
        stale!!.onFailed()

        assertEquals(LISTENING, c.state)
    }

    @Test
    fun `reset from any point goes idle, frees focus and silences the timers`() {
        val c = controller()
        c.talk()
        scheduler.advance(1_000)
        c.reset()
        assertEquals(IDLE, c.state)
        assertFalse(focus.held)
        assertEquals(listOf("start", "stop"), cues.played)
        scheduler.advance(60_000)
        assertEquals(IDLE, c.state)
    }
}
