package com.headquarters.garth.car.voice

import java.nio.ByteBuffer
import java.nio.ByteOrder
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

private fun wavOf(vararg samples: Short): ByteArray {
    val data = samples.size * 2
    val b = ByteBuffer.allocate(44 + data).order(ByteOrder.LITTLE_ENDIAN)
    b.put("RIFF".toByteArray()).putInt(36 + data).put("WAVE".toByteArray())
    b.put("fmt ".toByteArray()).putInt(16).putShort(1).putShort(1).putInt(24_000).putInt(48_000).putShort(2).putShort(16)
    b.put("data".toByteArray()).putInt(data)
    samples.forEach { b.putShort(it) }
    return b.array()
}

/** Plays Headquarters. Each entry of [streams] is what one connection to the reply stream does. */
private class FakeHq(
    var transcript: String = "what's the time",
    val streams: ArrayDeque<(since: Int, onEvent: (ReplyFrame?) -> Boolean) -> Unit> = ArrayDeque(),
) : HqApi {
    var transcribeFailures = ArrayDeque<TurnError>()
    var sayFailures = ArrayDeque<TurnError>()
    var speechFailure: TurnError? = null
    val said = mutableListOf<Triple<String, String, Boolean>>()
    val sinces = mutableListOf<Int>()
    val heard = mutableListOf<ByteArray>()
    val spoken = mutableListOf<String>()
    var aborted = false

    override fun transcribe(float32: ByteArray): String {
        heard += float32
        transcribeFailures.removeFirstOrNull()?.let { throw HqException(it) }
        return transcript
    }

    override fun say(text: String, messageId: String, cutOff: Boolean) {
        said += Triple(text, messageId, cutOff)
        sayFailures.removeFirstOrNull()?.let { throw HqException(it) }
    }

    override fun replies(messageId: String, since: Int, onEvent: (ReplyFrame?) -> Boolean) {
        sinces += since
        (streams.removeFirstOrNull() ?: throw HqException(TurnError.HQ_UNREACHABLE))(since, onEvent)
    }

    override fun speech(text: String): ByteArray {
        spoken += text
        speechFailure?.let { throw HqException(it) }
        return wavOf(1, 2, 3)
    }

    override fun abort() {
        aborted = true
    }
}

private class Heard : TurnListener {
    var transcripts = 0
    var reply: StreamedReply? = null
    var error: TurnError? = null
    var quiet = 0

    override fun onTranscript() {
        transcripts++
    }

    override fun onReply(reply: ReplyAudio) {
        this.reply = reply as StreamedReply
    }

    override fun onQuiet() {
        quiet++
    }

    override fun onFailed(error: TurnError) {
        this.error = error
    }
}

private val speech: ByteArray = ByteBuffer.allocate(16_000 * 2).order(ByteOrder.LITTLE_ENDIAN).apply {
    repeat(16_000) { i -> putShort((if (i % 2 == 0) 3000 else -3000).toShort()) }
}.array()

class HqTurnBackendTest {
    private var clock = 0L
    private val paused = mutableListOf<Long>()
    private var id = 0

    private fun backend(hq: HqApi?) = HqTurnBackend(
        api = { hq },
        post = { it() },
        spawn = { it() },
        pause = { paused += it; clock += it },
        now = { clock },
        newId = { "message-${++id}" },
    )

    private fun runTurn(hq: HqApi?, audio: ByteArray = speech, cutOff: Boolean = false): Heard {
        val heard = Heard()
        val b = backend(hq)
        b.begin(heard, cutOff)
        b.audio(audio, audio.size)
        b.audioEnded()
        return heard
    }

    private fun complete(vararg sentences: String): (Int, (ReplyFrame?) -> Boolean) -> Unit = { _, onEvent ->
        var seq = 1
        onEvent(ReplyFrame(seq++, "thinking"))
        for (s in sentences) onEvent(ReplyFrame(seq++, "speaking", say = s))
        onEvent(ReplyFrame(seq, "idle", done = true, spoke = sentences.isNotEmpty()))
    }

    private fun parts(reply: StreamedReply): List<Any> {
        val out = mutableListOf<Any>()
        while (true) {
            when (val n = reply.next(10)) {
                is StreamedReply.Next.End -> return out
                is StreamedReply.Next.Failed -> return out + n.error
                is StreamedReply.Next.Play -> out += n.part
            }
        }
    }

    @Test
    fun `a whole turn is heard, sent, and each sentence comes in Kokoro's voice`() {
        val hq = FakeHq(streams = ArrayDeque(listOf(complete("It's noon.", "Anything else?"))))
        val heard = runTurn(hq)
        assertEquals(1, heard.transcripts)
        assertNull(heard.error)
        assertEquals(listOf(Triple("what's the time", "message-1", false)), hq.said)
        assertEquals(listOf("It's noon.", "Anything else?"), hq.spoken)
        val played = parts(heard.reply!!)
        assertEquals(2, played.size)
        assertArrayEquals(shortArrayOf(1, 2, 3), (played[0] as StreamedReply.Part.Clip).clip.samples)
    }

    @Test
    fun `what goes to stt is float32 of the 16-bit audio, whole`() {
        val hq = FakeHq(streams = ArrayDeque(listOf(complete("Fine."))))
        runTurn(hq)
        assertEquals(speech.size * 2, hq.heard.single().size)
        val first = ByteBuffer.wrap(hq.heard.single()).order(ByteOrder.LITTLE_ENDIAN).float
        assertEquals(3000 / 32768f, first, 0.00001f)
    }

    @Test
    fun `the cut-off flag reaches Headquarters`() {
        val hq = FakeHq(streams = ArrayDeque(listOf(complete("Fine."))))
        runTurn(hq, cutOff = true)
        assertTrue(hq.said.single().third)
    }

    @Test
    fun `silence never reaches Headquarters`() {
        val hq = FakeHq()
        val heard = runTurn(hq, audio = ByteArray(32_000))
        assertEquals(TurnError.NO_SPEECH, heard.error)
        assertEquals(0, hq.heard.size)
    }

    @Test
    fun `speech recognition finding no words is no speech, not a message`() {
        for (nothing in listOf("", "   ", "...")) {
            val hq = FakeHq(transcript = nothing)
            val heard = runTurn(hq)
            assertEquals(TurnError.NO_SPEECH, heard.error)
            assertEquals(0, hq.said.size)
            assertEquals(0, heard.transcripts)
        }
    }

    @Test
    fun `not paired`() {
        assertEquals(TurnError.NOT_PAIRED, runTurn(null).error)
    }

    @Test
    fun `a revoked credential is reported as not paired, and isn't retried`() {
        val hq = FakeHq().apply { transcribeFailures = ArrayDeque(listOf(TurnError.NOT_PAIRED)) }
        assertEquals(TurnError.NOT_PAIRED, runTurn(hq).error)
        assertEquals(1, hq.heard.size)
    }

    @Test
    fun `unreachable after its retries is said as unreachable`() {
        val hq = FakeHq().apply { transcribeFailures = ArrayDeque(List(3) { TurnError.HQ_UNREACHABLE }) }
        assertEquals(TurnError.HQ_UNREACHABLE, runTurn(hq).error)
        assertEquals(3, hq.heard.size)
    }

    @Test
    fun `a resent message keeps its messageId, which is what makes it safe`() {
        val hq = FakeHq(streams = ArrayDeque(listOf(complete("Fine.")))).apply { sayFailures = ArrayDeque(listOf(TurnError.HQ_UNREACHABLE)) }
        val heard = runTurn(hq)
        assertEquals(2, hq.said.size)
        assertEquals(hq.said[0], hq.said[1])
        assertNotNull(heard.reply)
    }

    @Test
    fun `a dropped stream picks up after the last frame seen, without repeating a sentence`() {
        val dropping: (Int, (ReplyFrame?) -> Boolean) -> Unit = { _, onEvent ->
            onEvent(ReplyFrame(1, "thinking"))
            onEvent(ReplyFrame(2, "speaking", say = "First."))
            throw HqException(TurnError.HQ_UNREACHABLE)
        }
        val rest: (Int, (ReplyFrame?) -> Boolean) -> Unit = { _, onEvent ->
            onEvent(ReplyFrame(2, "speaking", say = "First.")) // a server replaying what it shouldn't
            onEvent(ReplyFrame(3, "speaking", say = "Second."))
            onEvent(ReplyFrame(4, "idle", done = true, spoke = true))
        }
        val hq = FakeHq(streams = ArrayDeque(listOf(dropping, rest)))
        val heard = runTurn(hq)
        assertEquals(listOf(0, 2), hq.sinces)
        assertEquals(listOf("First.", "Second."), hq.spoken)
        assertEquals(2, parts(heard.reply!!).size)
    }

    @Test
    fun `when HQ restarted and lost the turn the app says so instead of waiting`() {
        val hq = FakeHq(streams = ArrayDeque(listOf({ _, _ -> throw HqException(TurnError.ANSWER_LOST) })))
        assertEquals(TurnError.ANSWER_LOST, runTurn(hq).error)
    }

    @Test
    fun `a turn with no words ends in no answer`() {
        val hq = FakeHq(streams = ArrayDeque(listOf(complete())))
        val heard = runTurn(hq)
        assertEquals(TurnError.NO_ANSWER, heard.error)
        assertEquals(0, heard.quiet)
    }

    @Test
    fun `a turn HQ ended quiet ends with no reply and no error`() {
        val quiet: (Int, (ReplyFrame?) -> Boolean) -> Unit = { _, onEvent ->
            onEvent(ReplyFrame(1, "thinking"))
            onEvent(ReplyFrame(2, "idle", done = true, spoke = false, quiet = true))
        }
        val heard = runTurn(FakeHq(streams = ArrayDeque(listOf(quiet))))
        assertNull(heard.error)
        assertNull(heard.reply)
        assertEquals(1, heard.quiet)
    }

    @Test
    fun `a stream that keeps closing without an end doesn't loop for ever`() {
        val empty: (Int, (ReplyFrame?) -> Boolean) -> Unit = { _, _ -> }
        val hq = FakeHq(streams = ArrayDeque(List(10) { empty }))
        assertEquals(TurnError.HQ_UNREACHABLE, runTurn(hq).error)
        assertTrue(hq.sinces.size <= 3)
    }

    @Test
    fun `nothing said for 90 seconds, with HQ still there, is too slow`() {
        val beating: (Int, (ReplyFrame?) -> Boolean) -> Unit = { _, onEvent ->
            onEvent(ReplyFrame(1, "thinking"))
            while (true) {
                clock += 15_000
                onEvent(null)
            }
        }
        val hq = FakeHq(streams = ArrayDeque(listOf(beating)))
        assertEquals(TurnError.TOO_SLOW, runTurn(hq).error)
        assertTrue(clock in 90_000..105_000)
    }

    @Test
    fun `failing partway through a reply is told at that point in it`() {
        val hq = FakeHq(streams = ArrayDeque(listOf({ _, onEvent ->
            onEvent(ReplyFrame(1, "speaking", say = "First."))
            throw HqException(TurnError.ANSWER_LOST)
        })))
        val heard = runTurn(hq)
        assertNull(heard.error)
        assertEquals(TurnError.ANSWER_LOST, parts(heard.reply!!).last())
    }

    @Test
    fun `when Kokoro fails, the words still come, for the phone's own voice`() {
        val hq = FakeHq(streams = ArrayDeque(listOf(complete("Still here.")))).apply { speechFailure = TurnError.HQ_FAILED }
        val part = parts(runTurn(hq).reply!!).single()
        assertEquals("Still here.", (part as StreamedReply.Part.Words).text)
    }

    @Test
    fun `cancel ends the connections, and nothing more is heard from that turn`() {
        val heard = Heard()
        val hq = FakeHq()
        lateinit var b: HqTurnBackend
        hq.streams.addLast { _, onEvent ->
            b.cancel()
            assertEquals("told to stop reading", false, onEvent(ReplyFrame(1, "speaking", say = "Too late.")))
        }
        b = backend(hq)
        b.begin(heard, false)
        b.audio(speech, speech.size)
        b.audioEnded()
        assertTrue(hq.aborted)
        assertNull(heard.reply)
        assertNull(heard.error)
        assertEquals(emptyList<String>(), hq.spoken)
    }

    @Test
    fun `a reply that goes quiet ends rather than hold the music paused`() {
        assertEquals(StreamedReply.Next.End, StreamedReply().next(1))
    }
}
