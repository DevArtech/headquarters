package com.headquarters.garth.car.voice

import com.headquarters.garth.car.voice.VoiceState.*
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

private class FollowUpClock : Scheduler {
    private class Job(val at: Long, val task: () -> Unit) { var live = true }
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

private class FollowUpWords(override val endsOnQuestion: Boolean) : ReplyAudio

class FollowUpTest {
    private val clock = FollowUpClock()
    private var heldFocus = false
    private var acquires = 0
    private var lost: () -> Unit = {}
    private var turns = 0
    private var listener: TurnListener? = null
    private var sink: CaptureSink? = null
    private var captures = 0
    private var finish: () -> Unit = {}
    private val said = mutableListOf<TurnError>()

    private val controller = VoiceController(
        capture = object : VoiceCapture {
            override fun start(sink: CaptureSink) { captures++; this@FollowUpTest.sink = sink }
            override fun stop() = Unit
        },
        backend = object : TurnBackend {
            override fun begin(listener: TurnListener, cutOff: Boolean) { turns++; this@FollowUpTest.listener = listener }
            override fun audio(pcm: ByteArray, length: Int) = Unit
            override fun audioEnded() = Unit
            override fun cancel() = Unit
        },
        player = object : ReplyPlayer {
            override fun play(reply: ReplyAudio, onFinished: () -> Unit, onFailed: (TurnError) -> Unit) { finish = onFinished }
            override fun stop() = Unit
        },
        cues = SilentToneCues,
        focus = object : AudioFocusGate {
            override fun acquire(onLost: () -> Unit): Boolean { acquires++; lost = onLost; heldFocus = true; return true }
            override fun release() { heldFocus = false }
        },
        scheduler = clock,
        errorVoice = object : ErrorVoice {
            override fun say(error: TurnError, onDone: () -> Unit) { said += error; onDone() }
            override fun stop() = Unit
        },
    )

    private fun replyWith(question: Boolean) {
        controller.talk()
        sink!!.onSpeechEnded()
        listener!!.onTranscript()
        listener!!.onReply(FollowUpWords(question))
        assertEquals(SPEAKING, controller.state)
        finish()
    }

    @Test
    fun `a reply ending on a question opens the mic by itself, with the music kept paused`() {
        replyWith(question = true)
        val focusRequests = acquires
        assertEquals(IDLE, controller.state)
        assertTrue(heldFocus)
        clock.advance(300)
        assertEquals(LISTENING, controller.state)
        assertEquals(2, turns)
        assertEquals("switched to the recording's own focus, with no gap for the music", focusRequests + 1, acquires)
        assertTrue(heldFocus)
    }

    @Test
    fun `any other reply just ends`() {
        replyWith(question = false)
        assertFalse(heldFocus)
        clock.advance(5_000)
        assertEquals(IDLE, controller.state)
        assertEquals(1, turns)
    }

    @Test
    fun `no answer closes the mic without a word, and only once`() {
        replyWith(question = true)
        clock.advance(300)
        sink!!.onFailed(TurnError.NO_SPEECH)
        assertEquals(IDLE, controller.state)
        assertFalse(heldFocus)
        assertEquals(emptyList<TurnError>(), said)
        clock.advance(5_000)
        assertEquals(IDLE, controller.state)
        assertEquals(2, turns)
    }

    @Test
    fun `a tap that heard nothing still says so`() {
        controller.talk()
        sink!!.onFailed(TurnError.NO_SPEECH)
        assertEquals(listOf(TurnError.NO_SPEECH), said)
    }

    @Test
    fun `an answer goes the usual way, and can be asked another question`() {
        replyWith(question = true)
        clock.advance(300)
        sink!!.onSpeechEnded()
        assertEquals(TRANSCRIBING, controller.state)
        listener!!.onTranscript()
        listener!!.onReply(FollowUpWords(true))
        finish()
        clock.advance(300)
        assertEquals(LISTENING, controller.state)
        assertEquals(3, turns)
    }

    @Test
    fun `a tap in the gap starts one turn, not two`() {
        replyWith(question = true)
        controller.talk()
        assertEquals(LISTENING, controller.state)
        clock.advance(1_000)
        assertEquals(LISTENING, controller.state)
        assertEquals(2, turns)
    }

    @Test
    fun `with the panel hidden, as in reverse, the mic stays shut and the music comes back`() {
        controller.talk()
        sink!!.onSpeechEnded()
        listener!!.onTranscript()
        listener!!.onReply(FollowUpWords(true))
        controller.panelHidden()
        finish()
        assertFalse(heldFocus)
        clock.advance(1_000)
        assertEquals(IDLE, controller.state)
        assertEquals(1, turns)
    }

    @Test
    fun `hiding the panel in the gap stops it too`() {
        replyWith(question = true)
        controller.panelHidden()
        assertFalse(heldFocus)
        clock.advance(1_000)
        assertEquals(IDLE, controller.state)
        assertEquals(1, turns)
    }

    @Test
    fun `hiding the panel once the mic has opened for an answer leaves it open, and no answer closes it without a word`() {
        replyWith(question = true)
        clock.advance(300)
        assertEquals(LISTENING, controller.state)
        controller.panelHidden()
        assertEquals(LISTENING, controller.state)
        sink!!.onFailed(TurnError.NO_SPEECH)
        assertEquals(IDLE, controller.state)
        assertFalse(heldFocus)
        assertEquals(emptyList<TurnError>(), said)
    }

    @Test
    fun `losing the focus in the gap stops it, as something else wants the audio`() {
        replyWith(question = true)
        lost()
        clock.advance(1_000)
        assertEquals(IDLE, controller.state)
        assertEquals(1, turns)
    }

    @Test
    fun `what counts as a question`() {
        assertTrue(endsOnQuestion("Shall I send it?"))
        assertTrue(endsOnQuestion("You said 'Shall I?' "))
        assertFalse(endsOnQuestion("Very good, sir."))
        assertFalse(endsOnQuestion("Why? Because it broke."))
        assertFalse(endsOnQuestion(""))
    }
}
