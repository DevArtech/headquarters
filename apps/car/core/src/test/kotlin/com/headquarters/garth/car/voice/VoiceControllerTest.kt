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
            override fun begin(listener: TurnListener, cutOff: Boolean) {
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

    /** Remembers what it was asked to say and holds its callback, as a real voice does until the words are out. */
    private class RecordingVoice : ErrorVoice {
        val said = mutableListOf<TurnError>()
        var onDone: (() -> Unit)? = null
        var stops = 0

        override fun say(error: TurnError, onDone: () -> Unit) {
            said += error
            this.onDone = onDone
        }

        override fun stop() {
            stops++
            onDone = null
        }
    }

    /** A backend the test drives by hand. */
    private class ManualBackend : TurnBackend {
        var listener: TurnListener? = null
        val cutOffs = mutableListOf<Boolean>()
        var cancels = 0
        var audio = 0

        override fun begin(listener: TurnListener, cutOff: Boolean) {
            this.listener = listener
            cutOffs += cutOff
        }

        override fun audio(pcm: ByteArray, length: Int) {
            audio += length
        }

        override fun audioEnded() = Unit

        override fun cancel() {
            cancels++
        }
    }

    private class ManualCapture : VoiceCapture {
        var sink: CaptureSink? = null
        var starts = 0

        override fun start(sink: CaptureSink) {
            this.sink = sink
            starts++
        }

        override fun stop() = Unit
    }

    private class ManualPlayer : ReplyPlayer {
        var onFinished: (() -> Unit)? = null
        var stops = 0

        override fun play(reply: ReplyAudio, onFinished: () -> Unit, onFailed: (TurnError) -> Unit) {
            this.onFinished = onFinished
        }

        override fun stop() {
            stops++
        }
    }

    private fun manual(
        voice: ErrorVoice = SilentErrorVoice,
        backend: TurnBackend = ManualBackend(),
        capture: VoiceCapture = FakeVoiceCapture(scheduler),
        player: ReplyPlayer = ManualPlayer(),
        cueMillis: Long = 0,
        preflight: () -> TurnError? = { null },
    ) = VoiceController(
        capture, backend, player,
        object : ToneCues by cues {
            override val startCueMillis = cueMillis
        },
        focus, scheduler, 4_000, voice, preflight,
    )

    @Test
    fun `a problem found before listening is said aloud with focus held, then focus goes`() {
        for (problem in listOf(TurnError.NOT_PAIRED, TurnError.NO_MIC_PERMISSION)) {
            val voice = RecordingVoice()
            val c = manual(voice = voice, preflight = { problem })
            c.talk()
            assertEquals(ERROR, c.state)
            assertEquals(listOf(problem), voice.said)
            assertEquals("it never began listening", emptyList<String>(), cues.played)
            assertTrue("the music stays paused while it's said", focus.held)
            voice.onDone!!()
            assertFalse(focus.held)
            scheduler.advance(4_000)
            assertEquals(IDLE, c.state)
        }
    }

    @Test
    fun `every error the operator needs to hear has words, and those that would talk over a call have none`() {
        for (e in listOf(TurnError.NOT_PAIRED, TurnError.NO_MIC_PERMISSION, TurnError.HQ_UNREACHABLE, TurnError.NO_SPEECH)) assertTrue(e.name, !e.spoken.isNullOrBlank())
        assertEquals(null, TurnError.FOCUS_LOST.spoken)
    }

    @Test
    fun `the amber orb stays until the words are finished, however long they take`() {
        val voice = RecordingVoice()
        val c = manual(voice = voice, preflight = { TurnError.HQ_UNREACHABLE })
        c.talk()
        scheduler.advance(10_000)
        assertEquals(ERROR, c.state)
        voice.onDone!!()
        assertEquals(IDLE, c.state)
    }

    @Test
    fun `talk during an error stops the words and listens`() {
        val voice = RecordingVoice()
        var problem: TurnError? = TurnError.HQ_UNREACHABLE
        val c = manual(voice = voice, preflight = { problem })
        c.talk()
        val late = voice.onDone!!
        problem = null
        c.talk()
        assertEquals(LISTENING, c.state)
        assertTrue(voice.stops > 0)
        assertTrue(focus.held)
        late() // a late report from the words it stopped
        assertTrue("and that doesn't let go of the turn's focus", focus.held)
    }

    @Test
    fun `no speech heard is said aloud through the capture's failure`() {
        val voice = RecordingVoice()
        val capture = ManualCapture()
        val c = manual(voice = voice, capture = capture)
        c.talk()
        capture.sink!!.onFailed(TurnError.NO_SPEECH)
        assertEquals(ERROR, c.state)
        assertEquals(listOf(TurnError.NO_SPEECH), voice.said)
    }

    @Test
    fun `the microphone opens only once the start cue is over, and a tap before that still works`() {
        val capture = ManualCapture()
        val c = manual(capture = capture, cueMillis = 750)
        c.talk()
        assertEquals(LISTENING, c.state)
        assertEquals(0, capture.starts)
        scheduler.advance(749)
        assertEquals(0, capture.starts)
        scheduler.advance(1)
        assertEquals(1, capture.starts)

        val capture2 = ManualCapture()
        val c2 = manual(capture = capture2, cueMillis = 750)
        c2.talk()
        c2.talk()
        assertEquals(TRANSCRIBING, c2.state)
        scheduler.advance(1_000)
        assertEquals("the timer died with the tap", 0, capture2.starts)
    }

    @Test
    fun `tapping during a reply stops it, cancels what's still coming, and listens`() {
        val backend = ManualBackend()
        val player = ManualPlayer()
        val c = manual(backend = backend, player = player)
        c.talk()
        c.talk()
        backend.listener!!.onTranscript()
        backend.listener!!.onReply(FakeReply)
        assertEquals(SPEAKING, c.state)
        c.talk()
        assertEquals(LISTENING, c.state)
        assertEquals(1, player.stops)
        assertEquals(1, backend.cancels)
    }

    @Test
    fun `the backend hears whether the last reply was cut short, so a yes can't cover what wasn't heard`() {
        val backend = ManualBackend()
        val player = ManualPlayer()
        val c = manual(backend = backend, player = player)

        fun untilSpeaking() {
            c.talk()
            c.talk()
            backend.listener!!.onTranscript()
            backend.listener!!.onReply(FakeReply)
        }
        untilSpeaking()
        player.onFinished!!() // heard to the end
        untilSpeaking()
        untilSpeaking() // tapped during that reply
        assertEquals(listOf(false, false, true), backend.cutOffs)
    }

    @Test
    fun `a turn that heard nothing doesn't count as a reply cut short`() {
        val backend = ManualBackend()
        val c = manual(backend = backend)
        c.talk()
        c.talk()
        backend.listener!!.onFailed(TurnError.NO_SPEECH)
        c.talk()
        assertEquals(listOf(false, false), backend.cutOffs)
    }

    @Test
    fun `music the operator asked for taking over during a reply is no error`() {
        val backend = ManualBackend()
        val player = ManualPlayer()
        val voice = RecordingVoice()
        val c = manual(backend = backend, player = player, voice = voice)
        c.talk()
        c.talk()
        backend.listener!!.onTranscript()
        backend.listener!!.onReply(FakeReply)
        focus.onLost()
        assertEquals(IDLE, c.state)
        assertEquals(1, player.stops)
        assertEquals(emptyList<TurnError>(), voice.said)
    }

    @Test
    fun `losing focus to a call while listening shows amber and says nothing over it`() {
        val voice = RecordingVoice()
        val c = manual(voice = voice)
        c.talk()
        focus.onLost()
        assertEquals(ERROR, c.state)
        assertEquals(emptyList<TurnError>(), voice.said)
    }

    @Test
    fun `an abandoned turn's microphone can't feed the next turn`() {
        val backend = ManualBackend()
        val capture = ManualCapture()
        val c = manual(backend = backend, capture = capture)
        c.talk()
        val old = capture.sink!!
        c.talk()
        backend.listener!!.onFailed(TurnError.GENERIC)
        c.talk()
        old.onAudio(ByteArray(10), 10)
        assertEquals(0, backend.audio)
        capture.sink!!.onAudio(ByteArray(10), 10)
        assertEquals(10, backend.audio)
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
