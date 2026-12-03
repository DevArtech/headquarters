package com.headquarters.garth.car.voice

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** A panel's button: its words make a turn, with no microphone, marked as tapped. */
class TappedTurnTest {
    private class Hq : HqApi {
        val said = mutableListOf<String>()
        val tapped = mutableListOf<String>()
        var transcribed = 0

        override fun transcribe(float32: ByteArray): String {
            transcribed++
            return "heard"
        }

        override fun say(text: String, messageId: String, cutOff: Boolean) {
            said += text
        }

        override fun sayTapped(text: String, messageId: String, cutOff: Boolean) {
            tapped += text
        }

        override fun replies(messageId: String, since: Int, onEvent: (ReplyFrame?) -> Boolean) {
            onEvent(ReplyFrame(1, "speaking", say = "Sent."))
            onEvent(ReplyFrame(2, "idle", done = true, spoke = true))
        }

        override fun speech(text: String) = ByteArray(0) // not a WAV, so the phone's own voice says it
        override fun abort() = Unit
    }

    private class Listener : TurnListener {
        var transcripts = 0
        var reply: ReplyAudio? = null
        var error: TurnError? = null
        override fun onTranscript() {
            transcripts++
        }

        override fun onReply(reply: ReplyAudio) {
            this.reply = reply
        }

        override fun onQuiet() = Unit

        override fun onFailed(error: TurnError) {
            this.error = error
        }
    }

    @Test
    fun `the backend sends a tap's words as tapped, without transcribing anything`() {
        val hq = Hq()
        val backend = HqTurnBackend(api = { hq }, post = { it() }, spawn = { it() }, pause = {}, newId = { "message-1" })
        val heard = Listener()
        backend.typed(heard, cutOff = false, words = "yes, send it")
        assertEquals(listOf("yes, send it"), hq.tapped)
        assertEquals(emptyList<String>(), hq.said)
        assertEquals(0, hq.transcribed)
        assertEquals(1, heard.transcripts)
        assertTrue(heard.reply != null)
    }

    private class Clock : Scheduler {
        override fun schedule(delayMillis: Long, task: () -> Unit) = Cancellable {}
    }

    private class Backend : TurnBackend {
        val typed = mutableListOf<Pair<String, Boolean>>()
        var listener: TurnListener? = null
        override fun begin(listener: TurnListener, cutOff: Boolean) = Unit
        override fun typed(listener: TurnListener, cutOff: Boolean, words: String) {
            typed += words to cutOff
            this.listener = listener
        }

        override fun audio(pcm: ByteArray, length: Int) = Unit
        override fun audioEnded() = Unit
        override fun cancel() = Unit
    }

    private class Capture : VoiceCapture {
        var started = 0
        override fun start(sink: CaptureSink) {
            started++
        }

        override fun stop() = Unit
    }

    private class Focus : AudioFocusGate {
        var held = false
        override fun acquire(onLost: () -> Unit) = true.also { held = true }
        override fun release() {
            held = false
        }
    }

    @Test
    fun `the controller makes a turn of a tap, never opening the mic, even without mic permission`() {
        val backend = Backend()
        val capture = Capture()
        val focus = Focus()
        val c = VoiceController(capture, backend, FakeReplyPlayer(Clock()), SilentToneCues, focus, Clock(), preflight = { TurnError.NO_MIC_PERMISSION })
        val seen = mutableListOf<VoiceState>()
        c.onStateChanged = { seen += it }
        c.sendWords("read it again")
        assertEquals(listOf("read it again" to false), backend.typed)
        assertEquals(0, capture.started)
        assertEquals(VoiceState.TRANSCRIBING, c.state)
        assertFalse("not held, so the music plays until the reply", focus.held)
        backend.listener!!.onTranscript()
        assertEquals(VoiceState.THINKING, c.state)
        c.sendWords("   ")
        assertEquals("blank words are no turn", 1, backend.typed.size)
    }

    @Test
    fun `a tap that isn't paired is refused as a spoken turn would be`() {
        val backend = Backend()
        val c = VoiceController(Capture(), backend, FakeReplyPlayer(Clock()), SilentToneCues, Focus(), Clock(), preflight = { TurnError.NOT_PAIRED })
        c.sendWords("hello")
        assertEquals(VoiceState.ERROR, c.state)
        assertTrue(backend.typed.isEmpty())
    }
}
