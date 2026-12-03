package com.headquarters.garth.car.voice

import com.headquarters.garth.car.voice.VoiceState.*
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** Focus only while the operator is recorded or G.A.R.T.H.'s voice plays, so the music plays on while it thinks. */
class FocusPhasesTest {
    private class Clock : Scheduler {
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

    /** Hands out a fresh loss callback for each request, as Android does, so the test can play a stale one. */
    private class Focus : AudioFocusGate {
        var grant = true
        var held = false
        val uses = mutableListOf<FocusUse>()
        val losses = mutableListOf<() -> Unit>()
        var borrow: () -> Unit = {}
        var giveBack: () -> Unit = {}

        override fun onBorrowed(borrowed: () -> Unit, returned: () -> Unit) {
            borrow = borrowed
            giveBack = returned
        }

        override fun acquire(onLost: () -> Unit) = acquire(FocusUse.SPEECH, onLost)

        override fun acquire(use: FocusUse, onLost: () -> Unit): Boolean {
            uses += use
            losses += onLost
            held = grant
            return grant
        }

        override fun release() {
            held = false
        }
    }

    private class Player : ReplyPlayer {
        var gaps: PlaybackGaps? = null
        var finish: () -> Unit = {}
        var plays = 0
        var stops = 0
        var pauses = 0
        var resumes = 0

        override fun onGaps(gaps: PlaybackGaps) {
            this.gaps = gaps
        }

        override fun play(reply: ReplyAudio, onFinished: () -> Unit, onFailed: (TurnError) -> Unit) {
            plays++
            finish = onFinished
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

    private val clock = Clock()
    private val focus = Focus()
    private val player = Player()
    private val traces = mutableListOf<String>()
    private var listener: TurnListener? = null
    private var sink: CaptureSink? = null

    private object Question : ReplyAudio {
        override val endsOnQuestion = true
    }

    private val controller = build(SilentToneCues)

    /** The last built is the one the fakes talk to. */
    private fun build(cues: ToneCues, voice: ErrorVoice = SilentErrorVoice, preflight: () -> TurnError? = { null }) = VoiceController(
        capture = object : VoiceCapture {
            override fun start(sink: CaptureSink) {
                this@FocusPhasesTest.sink = sink
            }

            override fun stop() = Unit
        },
        backend = object : TurnBackend {
            override fun begin(listener: TurnListener, cutOff: Boolean) {
                this@FocusPhasesTest.listener = listener
            }

            override fun audio(pcm: ByteArray, length: Int) = Unit
            override fun audioEnded() = Unit
            override fun cancel() = Unit
        },
        player = player,
        cues = cues,
        focus = focus,
        scheduler = clock,
        trace = { traces += it },
        gapGraceMillis = 1_200,
        errorVoice = voice,
        preflight = preflight,
    )

    /** Holds its callback, as the phone's voice does until the words are out. */
    private class Voice : ErrorVoice {
        val said = mutableListOf<TurnError>()
        var done: (() -> Unit)? = null
        var stops = 0

        override fun say(error: TurnError, onDone: () -> Unit) {
            said += error
            done = onDone
        }

        override fun stop() {
            stops++
            done = null
        }
    }

    @Test
    fun `error words are never said without the focus, and the orb still shows and clears`() {
        val voice = Voice()
        val c = build(SilentToneCues, voice, preflight = { TurnError.HQ_UNREACHABLE })
        focus.grant = false
        c.talk()
        assertEquals(ERROR, c.state)
        assertTrue("nothing said over a call", voice.said.isEmpty())
        assertTrue(traces.contains("error words for HQ_UNREACHABLE not said, as the focus was refused"))
        clock.advance(4_000)
        assertEquals(IDLE, c.state)
    }

    @Test
    fun `error words are said with the focus held, and it goes once they're said`() {
        val voice = Voice()
        val c = build(SilentToneCues, voice, preflight = { TurnError.HQ_UNREACHABLE })
        c.talk()
        assertEquals(listOf(TurnError.HQ_UNREACHABLE), voice.said)
        assertTrue(focus.held)
        voice.done!!()
        assertFalse(focus.held)
    }

    @Test
    fun `a lend during error words stops them, and the orb doesn't stay amber for good`() {
        val voice = Voice()
        val c = build(SilentToneCues, voice, preflight = { TurnError.HQ_UNREACHABLE })
        c.talk()
        focus.borrow()
        assertTrue("stopped, not said into a muted car", voice.stops > 0)
        assertFalse(focus.held)
        clock.advance(4_000)
        assertEquals(IDLE, c.state)
    }

    private val gaps get() = player.gaps!!

    /** Talk, speak, and G.A.R.T.H. starts the reply. */
    private fun speaking() {
        controller.talk()
        sink!!.onSpeechEnded()
        listener!!.onTranscript()
        listener!!.onReply(FakeReply)
        assertEquals(SPEAKING, controller.state)
    }

    @Test
    fun `the focus is held while recording, and let go while it's transcribed and thought about`() {
        controller.talk()
        assertEquals(LISTENING, controller.state)
        assertTrue(focus.held)
        assertEquals(listOf(FocusUse.RECORDING), focus.uses)
        sink!!.onSpeechEnded()
        assertEquals(TRANSCRIBING, controller.state)
        assertFalse("the music comes back while it's transcribed", focus.held)
        listener!!.onTranscript()
        clock.advance(30_000)
        assertEquals(THINKING, controller.state)
        assertFalse("and while tools run", focus.held)
        assertEquals("nothing is asked for while thinking", 1, focus.uses.size)
    }

    @Test
    fun `the reply asks for speech focus before it plays`() {
        controller.talk()
        sink!!.onSpeechEnded()
        listener!!.onTranscript()
        assertEquals(0, player.plays)
        listener!!.onReply(FakeReply)
        assertTrue(focus.held)
        assertEquals(listOf(FocusUse.RECORDING, FocusUse.SPEECH), focus.uses)
        assertEquals(1, player.plays)
        player.finish()
        assertEquals(IDLE, controller.state)
        assertFalse(focus.held)
    }

    @Test
    fun `a short gap between sentences keeps the focus`() {
        speaking()
        gaps.silent()
        clock.advance(1_199)
        assertTrue(focus.held)
        var went = false
        gaps.sounding { went = true }
        assertTrue(went)
        assertEquals("no second request", 2, focus.uses.size)
        clock.advance(10_000)
        assertTrue("the gap's release was called off", focus.held)
    }

    @Test
    fun `a long gap lets the focus go, and it's asked for again before the next sentence`() {
        speaking()
        gaps.silent()
        clock.advance(1_200)
        assertFalse("the music comes back while it works", focus.held)
        assertEquals(SPEAKING, controller.state)
        var went = false
        gaps.sounding {
            assertTrue("held before a word plays", focus.held)
            went = true
        }
        assertTrue(went)
        assertEquals(listOf(FocusUse.RECORDING, FocusUse.SPEECH, FocusUse.SPEECH), focus.uses)
        player.finish()
        assertEquals(IDLE, controller.state)
        assertFalse(focus.held)
    }

    @Test
    fun `music resuming in a gap doesn't cancel the rest of the reply`() {
        speaking()
        gaps.silent()
        clock.advance(1_200)
        // whatever the released request still says, and a lend that isn't ours, change nothing
        focus.losses.forEach { it() }
        focus.borrow()
        assertEquals(SPEAKING, controller.state)
        assertEquals(0, player.stops)
        assertEquals(0, player.pauses)
        var went = false
        gaps.sounding { went = true }
        assertTrue(went)
        player.finish()
        assertEquals(IDLE, controller.state)
    }

    @Test
    fun `a permanent loss while the focus is held still stops the reply`() {
        speaking()
        focus.losses.last()()
        assertEquals(IDLE, controller.state)
        assertEquals(1, player.stops)
    }

    @Test
    fun `a lend during playback pauses the reply and resumes it`() {
        speaking()
        focus.borrow()
        assertEquals(1, player.pauses)
        assertEquals(SPEAKING, controller.state)
        clock.advance(60_000)
        focus.giveBack()
        assertEquals(1, player.resumes)
        assertEquals(SPEAKING, controller.state)
        player.finish()
        assertEquals(IDLE, controller.state)
    }

    @Test
    fun `a sentence within the grace period gets no lead-in, as the focus never left`() {
        speaking()
        gaps.silent()
        clock.advance(600)
        var refocused: Boolean? = null
        gaps.sounding { refocused = it }
        assertEquals(false, refocused)
    }

    @Test
    fun `a sentence just after the previous one drained, with no wait at all, gets no lead-in`() {
        speaking()
        gaps.silent()
        var refocused: Boolean? = null
        gaps.sounding { refocused = it }
        assertEquals(false, refocused)
    }

    @Test
    fun `a sentence after the focus was let go and asked for again gets the lead-in`() {
        speaking()
        gaps.silent()
        clock.advance(1_200)
        var refocused: Boolean? = null
        gaps.sounding { refocused = it }
        assertEquals(true, refocused)
        assertTrue(focus.held)
    }

    @Test
    fun `a sentence that had to wait for refused focus still gets the lead-in once it's granted`() {
        speaking()
        gaps.silent()
        clock.advance(1_200)
        focus.grant = false
        var refocused: Boolean? = null
        gaps.sounding { refocused = it }
        assertEquals(null, refocused)
        focus.grant = true
        clock.advance(1_000)
        assertEquals(true, refocused)
    }

    @Test
    fun `a lend in a gap keeps the focus until it's back, then the gap goes on`() {
        speaking()
        gaps.silent()
        clock.advance(600)
        focus.borrow()
        clock.advance(5_000)
        assertTrue("still held, so the camera's return can be heard", focus.held)
        focus.giveBack()
        assertEquals(1, player.resumes)
        clock.advance(1_200)
        assertFalse(focus.held)
        assertEquals(SPEAKING, controller.state)
    }

    @Test
    fun `a lend that outlasts its limit still ends the reply`() {
        speaking()
        focus.borrow()
        clock.advance(120_000)
        assertEquals(IDLE, controller.state)
        assertFalse(focus.held)
    }

    @Test
    fun `a sentence refused the focus waits and asks again, rather than playing over a call`() {
        speaking()
        gaps.silent()
        clock.advance(1_200)
        focus.grant = false
        var went = false
        gaps.sounding { went = true }
        assertFalse(went)
        assertEquals(SPEAKING, controller.state)
        clock.advance(3_000)
        assertFalse(went)
        focus.grant = true
        clock.advance(1_000)
        assertTrue(went)
        assertTrue(focus.held)
    }

    @Test
    fun `a reply refused the focus for two minutes is dropped`() {
        controller.talk()
        sink!!.onSpeechEnded()
        listener!!.onTranscript()
        focus.grant = false
        listener!!.onReply(FakeReply)
        assertEquals(0, player.plays)
        clock.advance(120_000)
        assertEquals(IDLE, controller.state)
        assertEquals(0, player.plays)
    }

    @Test
    fun `talk in a gap records with focus, and the old reply's gap can't release it`() {
        speaking()
        gaps.silent()
        clock.advance(600)
        controller.talk()
        assertEquals(LISTENING, controller.state)
        clock.advance(5_000)
        assertTrue("recording keeps the focus", focus.held)
    }

    @Test
    fun `talk during a reply switches to the recording's exclusive focus before the mic opens`() {
        speaking()
        val speech = focus.losses.last()
        controller.talk()
        assertEquals(LISTENING, controller.state)
        assertTrue(focus.held)
        assertEquals(listOf(FocusUse.RECORDING, FocusUse.SPEECH, FocusUse.RECORDING), focus.uses)
        assertTrue(traces.contains("focus switched for recording (recording): granted"))
        speech() // the speech request it replaced has nothing more to say
        assertEquals(LISTENING, controller.state)
        focus.losses.last()()
        assertEquals("the recording's own loss still counts", ERROR, controller.state)
    }

    @Test
    fun `the follow-up mic switches to the recording's exclusive focus too`() {
        controller.talk()
        sink!!.onSpeechEnded()
        listener!!.onTranscript()
        listener!!.onReply(Question)
        player.finish()
        assertTrue("kept between the question and the mic", focus.held)
        assertEquals(FocusUse.SPEECH, focus.uses.last())
        clock.advance(300)
        assertEquals(LISTENING, controller.state)
        assertEquals(FocusUse.RECORDING, focus.uses.last())
        assertTrue(focus.held)
    }

    @Test
    fun `a lend during the stop cue lets the focus go, so it isn't held through thinking`() {
        val c = build(object : ToneCues {
            override val stopCueMillis = 500L
            override fun listeningStarted() = Unit
            override fun listeningStopped() = Unit
        })
        c.talk()
        sink!!.onSpeechEnded()
        assertEquals(TRANSCRIBING, c.state)
        assertTrue("held while the cue plays", focus.held)
        focus.borrow()
        assertFalse(focus.held)
        listener!!.onTranscript()
        focus.giveBack()
        assertFalse(focus.held)
        clock.advance(200_000)
        assertEquals("no lend limit ended the turn", THINKING, c.state)
        assertFalse(focus.held)
    }

    @Test
    fun `without a lend, the stop cue's focus goes once it has played`() {
        val c = build(object : ToneCues {
            override val stopCueMillis = 500L
            override fun listeningStarted() = Unit
            override fun listeningStopped() = Unit
        })
        c.talk()
        sink!!.onSpeechEnded()
        clock.advance(499)
        assertTrue(focus.held)
        clock.advance(1)
        assertFalse(focus.held)
    }

    @Test
    fun `a tapped panel button doesn't pause the music until the reply`() {
        controller.sendWords("read it again")
        assertFalse(focus.held)
        assertTrue(focus.uses.isEmpty())
        listener!!.onTranscript()
        listener!!.onReply(FakeReply)
        assertTrue(focus.held)
        assertEquals(listOf(FocusUse.SPEECH), focus.uses)
    }

    @Test
    fun `the trace says when focus is asked for and let go, and why`() {
        speaking()
        gaps.silent()
        clock.advance(1_200)
        gaps.sounding {}
        player.finish()
        assertEquals(
            listOf(
                "focus requested for recording (recording): granted",
                "focus released after recording",
                "focus requested for reply (speech): granted",
                "focus released in a gap between sentences",
                "focus requested for next sentence (speech): granted",
                "focus released after speaking",
            ),
            traces.filter { it.startsWith("focus") },
        )
    }
}
