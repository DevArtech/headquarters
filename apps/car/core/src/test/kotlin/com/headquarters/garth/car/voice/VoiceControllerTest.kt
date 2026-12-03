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
    var borrow: () -> Unit = {}
    var giveBack: () -> Unit = {}

    override fun onBorrowed(borrowed: () -> Unit, returned: () -> Unit) {
        borrow = borrowed
        giveBack = returned
    }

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
    fun `focus is held while recording and speaking, not while thinking, and released at idle`() {
        val c = controller()
        c.talk()
        assertTrue(focus.held)
        scheduler.advance(4_500)
        assertEquals(THINKING, c.state)
        assertFalse("the music plays while it thinks", focus.held)
        scheduler.advance(4_499)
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
        assertEquals("asked again, as thinking had let it go", 2, focus.acquires)
        assertTrue(focus.held)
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
        var ended = 0

        override fun begin(listener: TurnListener, cutOff: Boolean) {
            this.listener = listener
            cutOffs += cutOff
        }

        override fun audio(pcm: ByteArray, length: Int) {
            audio += length
        }

        override fun audioEnded() {
            ended++
        }

        override fun cancel() {
            cancels++
        }
    }

    private class ManualCapture : VoiceCapture {
        var sink: CaptureSink? = null
        var starts = 0
        var stops = 0
        val hidden = mutableListOf<Boolean>()

        override fun start(sink: CaptureSink) {
            this.sink = sink
            starts++
        }

        override fun stop() {
            stops++
        }

        override fun panelHidden(hidden: Boolean) {
            this.hidden += hidden
        }
    }

    private class ManualPlayer : ReplyPlayer {
        var onFinished: (() -> Unit)? = null
        var stops = 0
        var plays = 0
        var pauses = 0
        var resumes = 0

        override fun play(reply: ReplyAudio, onFinished: () -> Unit, onFailed: (TurnError) -> Unit) {
            plays++
            this.onFinished = onFinished
        }

        override fun stop() {
            stops++
        }

        override fun pause() {
            pauses++
        }

        override fun resume() {
            resumes++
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
    fun `silent car cues open the microphone immediately and keep the full voice turn working`() {
        val capture = ManualCapture()
        val c = VoiceController(
            capture, FakeTurnBackend(scheduler, 1_000, 2_000),
            FakeReplyPlayer(scheduler, speakMillis = 3_000),
            SilentToneCues, focus, scheduler,
        )
        c.talk()
        assertEquals(LISTENING, c.state)
        assertEquals(1, capture.starts)
        c.talk()
        assertEquals(TRANSCRIBING, c.state)
        scheduler.advance(1_000 + 2_000 + 3_000)
        assertEquals(IDLE, c.state)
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
    fun `the backup camera coming up while listening leaves the mic open`() {
        val backend = ManualBackend()
        val capture = ManualCapture()
        val c = manual(backend = backend, capture = capture)
        c.talk()
        c.panelHidden()
        assertEquals(LISTENING, c.state)
        assertEquals(0, capture.stops)
        assertEquals(0, backend.ended)
        assertEquals(0, backend.cancels)
        assertTrue(focus.held)
        assertEquals(listOf(true), capture.hidden)
    }

    @Test
    fun `speech ending while hidden sends the turn as usual, and its reply is said`() {
        val backend = ManualBackend()
        val capture = ManualCapture()
        val player = ManualPlayer()
        val c = manual(backend = backend, capture = capture, player = player)
        c.talk()
        c.panelHidden()
        capture.sink!!.onAudio(ByteArray(10), 10)
        capture.sink!!.onSpeechEnded()
        assertEquals(TRANSCRIBING, c.state)
        assertEquals(1, capture.stops)
        assertEquals(1, backend.ended)
        backend.listener!!.onTranscript()
        backend.listener!!.onReply(FakeReply)
        assertEquals(1, player.plays)
        player.onFinished!!()
        assertEquals(IDLE, c.state)
        scheduler.advance(120_000)
        assertEquals("no timer was left behind", 1, backend.ended)
    }

    @Test
    fun `back on screen while still listening, Talk ends it`() {
        val backend = ManualBackend()
        val capture = ManualCapture()
        val c = manual(backend = backend, capture = capture)
        c.talk()
        c.panelHidden()
        c.panelShown()
        assertEquals(LISTENING, c.state)
        assertEquals(listOf(true, false), capture.hidden)
        c.talk()
        assertEquals(TRANSCRIBING, c.state)
        assertEquals(1, backend.ended)
    }

    @Test
    fun `a hidden mic that keeps delivering stops at the limit even if the speech never ends`() {
        val backend = ManualBackend()
        val capture = ManualCapture()
        val c = manual(backend = backend, capture = capture)
        c.talk()
        c.panelHidden()
        repeat(114) {
            capture.sink!!.onAudio(ByteArray(10), 10)
            scheduler.advance(1_000)
        }
        assertEquals(LISTENING, c.state)
        capture.sink!!.onAudio(ByteArray(10), 10)
        scheduler.advance(1_000)
        assertEquals(TRANSCRIBING, c.state)
        assertEquals(1, backend.ended)
        assertEquals(1, capture.stops)
    }

    @Test
    fun `the limit holds with the panel on screen too, where a blocked read used to wait for a tap`() {
        val backend = ManualBackend()
        val c = manual(backend = backend, capture = ManualCapture())
        c.talk()
        scheduler.advance(114_999)
        assertEquals(LISTENING, c.state)
        scheduler.advance(1)
        assertEquals(TRANSCRIBING, c.state)
        assertEquals(1, backend.ended)
    }

    @Test
    fun `a hidden mic that stops delivering sends what it heard, and isn't held open`() {
        val backend = ManualBackend()
        val capture = ManualCapture()
        val c = manual(backend = backend, capture = capture)
        c.talk()
        capture.sink!!.onAudio(ByteArray(10), 10)
        c.panelHidden()
        capture.sink!!.onAudio(ByteArray(10), 10)
        scheduler.advance(5_000)
        assertEquals("it delivered in that time", LISTENING, c.state)
        scheduler.advance(5_000)
        assertEquals(TRANSCRIBING, c.state)
        assertEquals(1, backend.ended)
        assertEquals(0, backend.cancels)
        assertEquals(1, capture.stops)
    }

    @Test
    fun `a mic that keeps delivering isn't taken for stalled`() {
        val capture = ManualCapture()
        val c = manual(capture = capture)
        c.talk()
        c.panelHidden()
        repeat(60) {
            capture.sink!!.onAudio(ByteArray(10), 10)
            scheduler.advance(1_000)
        }
        assertEquals(LISTENING, c.state)
    }

    @Test
    fun `an empty read doesn't count as the mic delivering`() {
        val capture = ManualCapture()
        val c = manual(capture = capture)
        c.talk()
        c.panelHidden()
        repeat(10) {
            capture.sink!!.onAudio(ByteArray(10), 0)
            scheduler.advance(1_000)
        }
        assertEquals(TRANSCRIBING, c.state)
    }

    @Test
    fun `the mic failing part way through sends what it heard rather than lose it`() {
        val backend = ManualBackend()
        val capture = ManualCapture()
        val voice = RecordingVoice()
        val c = manual(backend = backend, capture = capture, voice = voice)
        c.talk()
        c.panelHidden()
        capture.sink!!.onAudio(ByteArray(10), 10)
        capture.sink!!.onFailed(TurnError.MIC_FAILED)
        assertEquals(TRANSCRIBING, c.state)
        assertEquals(1, backend.ended)
        assertEquals(0, backend.cancels)
        assertEquals(emptyList<TurnError>(), voice.said)
    }

    @Test
    fun `the mic failing before it heard anything is still said aloud`() {
        val capture = ManualCapture()
        val voice = RecordingVoice()
        val c = manual(capture = capture, voice = voice)
        c.talk()
        capture.sink!!.onFailed(TurnError.MIC_FAILED)
        assertEquals(ERROR, c.state)
        assertEquals(listOf(TurnError.MIC_FAILED), voice.said)
    }

    @Test
    fun `a stuck reader failing after its recording is over leaves the turn alone`() {
        val backend = ManualBackend()
        val capture = ManualCapture()
        val c = manual(backend = backend, capture = capture)
        c.talk()
        capture.sink!!.onAudio(ByteArray(10), 10)
        c.talk()
        capture.sink!!.onFailed(TurnError.MIC_FAILED)
        assertEquals(TRANSCRIBING, c.state)
        assertEquals(0, backend.cancels)
    }

    @Test
    fun `saying nothing while hidden gives up as it does on screen`() {
        val capture = ManualCapture()
        val voice = RecordingVoice()
        val c = manual(capture = capture, voice = voice)
        c.talk()
        c.panelHidden()
        capture.sink!!.onFailed(TurnError.NO_SPEECH)
        assertEquals(ERROR, c.state)
        assertEquals(listOf(TurnError.NO_SPEECH), voice.said)
    }

    @Test
    fun `an abandoned recording's watch and limit die with it`() {
        val backend = ManualBackend()
        val capture = ManualCapture()
        val c = manual(backend = backend, capture = capture)
        c.talk()
        c.panelHidden()
        c.reset()
        scheduler.advance(120_000)
        assertEquals(IDLE, c.state)
        assertEquals(0, backend.ended)
    }

    @Test
    fun `hiding twice sets one watch, and it's gone once it has fired`() {
        val backend = ManualBackend()
        val capture = ManualCapture()
        val c = manual(backend = backend, capture = capture)
        c.talk()
        c.panelHidden()
        c.panelHidden()
        scheduler.advance(5_000)
        assertEquals(TRANSCRIBING, c.state)
        assertEquals(1, backend.ended)
        scheduler.advance(20_000)
        assertEquals(1, backend.ended)
    }

    @Test
    fun `a quiet turn goes back to idle with no words, no error and no focus taken`() {
        val voice = RecordingVoice()
        val backend = ManualBackend()
        val player = ManualPlayer()
        val c = manual(voice = voice, backend = backend, player = player)
        c.talk()
        c.talk()
        backend.listener!!.onTranscript()
        val acquired = focus.acquires
        backend.listener!!.onQuiet()
        assertEquals(IDLE, c.state)
        assertEquals(emptyList<TurnError>(), voice.said)
        assertEquals(0, player.plays)
        assertFalse("the music plays on", focus.held)
        assertEquals("no focus asked for after it", acquired, focus.acquires)
        scheduler.advance(10_000)
        assertEquals(IDLE, c.state)
        c.talk()
        assertEquals("nothing was owed, so the next turn wasn't cut off", false, backend.cutOffs.last())
    }

    @Test
    fun `a turn with no answer and no quiet still says so`() {
        val voice = RecordingVoice()
        val backend = ManualBackend()
        val c = manual(voice = voice, backend = backend)
        c.talk()
        c.talk()
        backend.listener!!.onTranscript()
        backend.listener!!.onFailed(TurnError.NO_ANSWER)
        assertEquals(ERROR, c.state)
        assertEquals(listOf(TurnError.NO_ANSWER), voice.said)
    }

    @Test
    fun `the backup camera coming up while thinking doesn't stop the turn, and the reply is still said`() {
        val backend = ManualBackend()
        val player = ManualPlayer()
        val c = manual(backend = backend, player = player)
        c.talk()
        c.talk()
        backend.listener!!.onTranscript()
        c.panelHidden()
        assertEquals(THINKING, c.state)
        assertEquals(0, backend.cancels)
        assertFalse("none is held while thinking", focus.held)
        backend.listener!!.onReply(FakeReply)
        assertEquals(SPEAKING, c.state)
        assertTrue(focus.held)
        assertEquals(1, player.plays)
        c.panelHidden()
        assertEquals(0, player.stops)
        player.onFinished!!()
        assertEquals(IDLE, c.state)
        assertFalse(focus.held)
    }

    @Test
    fun `focus borrowed during a reply holds it and carries on when it comes back`() {
        val backend = ManualBackend()
        val player = ManualPlayer()
        val c = manual(backend = backend, player = player)
        c.talk()
        c.talk()
        backend.listener!!.onTranscript()
        backend.listener!!.onReply(FakeReply)
        focus.borrow()
        assertEquals(SPEAKING, c.state)
        assertEquals(1, player.pauses)
        assertEquals(0, player.stops)
        assertEquals(0, backend.cancels)
        focus.giveBack()
        assertEquals(1, player.resumes)
        scheduler.advance(600_000)
        assertEquals("the limit no longer applies", SPEAKING, c.state)
        player.onFinished!!()
        assertEquals(IDLE, c.state)
    }

    @Test
    fun `a lend while transcribing isn't ours, so the reply asks for focus and a lend after that holds it`() {
        val backend = ManualBackend()
        val player = ManualPlayer()
        val c = manual(backend = backend, player = player)
        c.talk()
        c.talk()
        focus.borrow()
        assertEquals(TRANSCRIBING, c.state)
        assertFalse(focus.held)
        backend.listener!!.onTranscript()
        val before = focus.acquires
        backend.listener!!.onReply(FakeReply)
        assertEquals(before + 1, focus.acquires)
        assertEquals(1, player.plays)
        assertEquals(0, player.pauses)
        focus.borrow()
        assertEquals(1, player.pauses)
        focus.giveBack()
        assertEquals(1, player.resumes)
    }

    @Test
    fun `focus never returned gives up in the end, so the music isn't kept waiting`() {
        val backend = ManualBackend()
        val player = ManualPlayer()
        val c = manual(backend = backend, player = player)
        c.talk()
        c.talk()
        backend.listener!!.onTranscript()
        backend.listener!!.onReply(FakeReply)
        focus.borrow()
        scheduler.advance(119_999)
        assertEquals(SPEAKING, c.state)
        scheduler.advance(1)
        assertEquals(IDLE, c.state)
        assertEquals(1, player.stops)
        assertEquals(1, backend.cancels)
        assertFalse(focus.held)
        focus.giveBack()
        assertEquals("too late to matter", 0, player.resumes)
    }

    @Test
    fun `Talk while focus is borrowed asks for focus again before opening the mic`() {
        val backend = ManualBackend()
        val c = manual(backend = backend)
        c.talk()
        c.talk()
        backend.listener!!.onTranscript()
        focus.borrow()
        val before = focus.acquires
        c.talk()
        assertEquals(LISTENING, c.state)
        assertEquals(before + 1, focus.acquires)
        scheduler.advance(120_000)
        assertEquals("the old limit went with the old turn, and the mic's timer ended this one", TRANSCRIBING, c.state)
    }

    @Test
    fun `focus taken for good during a reply still stops it, for the music the operator asked for`() {
        val backend = ManualBackend()
        val player = ManualPlayer()
        val c = manual(backend = backend, player = player)
        c.talk()
        c.talk()
        backend.listener!!.onTranscript()
        backend.listener!!.onReply(FakeReply)
        focus.borrow()
        focus.onLost()
        assertEquals(IDLE, c.state)
        assertEquals(1, player.stops)
        scheduler.advance(120_000)
        assertEquals(IDLE, c.state)
    }

    @Test
    fun `focus borrowed while listening leaves the recording going`() {
        val backend = ManualBackend()
        val capture = ManualCapture()
        val c = manual(backend = backend, capture = capture)
        c.talk()
        focus.borrow()
        assertEquals(LISTENING, c.state)
        assertEquals(0, capture.stops)
        assertEquals(0, backend.cancels)
        focus.giveBack()
        assertEquals(LISTENING, c.state)
        capture.sink!!.onSpeechEnded()
        assertEquals(TRANSCRIBING, c.state)
        assertEquals(1, backend.ended)
    }

    @Test
    fun `focus borrowed while listening goes with the recording's focus, and the reply asks afresh`() {
        val backend = ManualBackend()
        val capture = ManualCapture()
        val player = ManualPlayer()
        val c = manual(backend = backend, capture = capture, player = player)
        c.talk()
        focus.borrow()
        capture.sink!!.onSpeechEnded()
        assertFalse(focus.held)
        backend.listener!!.onTranscript()
        backend.listener!!.onReply(FakeReply)
        assertEquals(SPEAKING, c.state)
        assertTrue(focus.held)
        assertEquals(1, player.plays)
        assertEquals("only the recording's lend paused anything", 1, player.pauses)
        focus.giveBack()
        assertEquals("a return to a request let go of means nothing", 0, player.resumes)
        scheduler.advance(120_000)
        assertEquals("and the old limit went with it", SPEAKING, c.state)
    }

    @Test
    fun `the recording's own limit comes before the wait on borrowed focus`() {
        val backend = ManualBackend()
        val capture = ManualCapture()
        val c = manual(backend = backend, capture = capture)
        c.talk()
        focus.borrow()
        scheduler.advance(115_000)
        assertEquals("sent, not dropped", TRANSCRIBING, c.state)
        assertEquals(1, backend.ended)
        assertEquals(0, backend.cancels)
    }

    @Test
    fun `focus taken for good while listening still stops the recording`() {
        val capture = ManualCapture()
        val c = manual(capture = capture)
        c.talk()
        focus.borrow()
        focus.onLost()
        assertEquals(ERROR, c.state)
        assertEquals(1, capture.stops)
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
