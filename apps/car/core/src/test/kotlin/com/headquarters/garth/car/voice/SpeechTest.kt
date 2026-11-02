package com.headquarters.garth.car.voice

import com.headquarters.garth.car.voice.EndOfSpeechDetector.Verdict
import java.nio.ByteBuffer
import java.nio.ByteOrder
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

private const val RATE = EndOfSpeechDetector.SAMPLE_RATE

/** 16-bit little-endian PCM, as the car's microphone hands over. */
private fun pcm(millis: Long, amplitude: Short): ByteArray {
    val n = (millis * RATE / 1000).toInt()
    val out = ByteBuffer.allocate(n * 2).order(ByteOrder.LITTLE_ENDIAN)
    repeat(n) { i -> out.putShort(if (i % 2 == 0) amplitude else (-amplitude).toShort()) }
    return out.array()
}

private val LOUD: Short = (0.1 * 32768).toInt().toShort()
private val QUIET: Short = (0.005 * 32768).toInt().toShort() // under the threshold

/** Feeds audio in the car's buffer size (AUDIO_CONTENT_BUFFER_SIZE) and answers the first verdict that isn't "keep listening". */
private fun EndOfSpeechDetector.run(audio: ByteArray, buffer: Int = 512): Verdict {
    var at = 0
    while (at < audio.size) {
        val chunk = audio.copyOfRange(at, minOf(at + buffer, audio.size))
        val v = feed(chunk, chunk.size)
        if (v != Verdict.KEEP_LISTENING) return v
        at += chunk.size
    }
    return Verdict.KEEP_LISTENING
}

class EndOfSpeechDetectorTest {
    @Test
    fun `the thresholds are the browser's`() {
        assertEquals(0.012, EndOfSpeechDetector.SPEECH_RMS, 0.0)
        assertEquals(1_300L, EndOfSpeechDetector.END_PAUSE_MS)
        assertEquals(10_000L, EndOfSpeechDetector.NO_SPEECH_MS)
        assertEquals(110_000L, EndOfSpeechDetector.MAX_MS)
    }

    @Test
    fun `speech and then a pause of 1300 ms ends it, and no sooner`() {
        val d = EndOfSpeechDetector()
        assertEquals(Verdict.KEEP_LISTENING, d.run(pcm(1_000, LOUD)))
        assertTrue(d.heardSpeech)
        assertEquals(Verdict.KEEP_LISTENING, d.run(pcm(1_200, QUIET)))
        assertEquals(Verdict.SPEECH_ENDED, d.run(pcm(300, QUIET)))
    }

    @Test
    fun `talking again before the pause is up keeps it open`() {
        val d = EndOfSpeechDetector()
        d.run(pcm(1_000, LOUD))
        d.run(pcm(1_000, QUIET))
        d.run(pcm(500, LOUD))
        assertEquals(Verdict.KEEP_LISTENING, d.run(pcm(1_000, QUIET)))
    }

    @Test
    fun `silence gives up after ten seconds`() {
        val d = EndOfSpeechDetector()
        assertEquals(Verdict.KEEP_LISTENING, d.run(pcm(9_900, QUIET)))
        assertEquals(Verdict.NO_SPEECH, d.run(pcm(200, QUIET)))
        assertFalse(d.heardSpeech)
    }

    @Test
    fun `a click is not speech, whatever size the buffers are`() {
        // 60 ms: well over three of the car's 16 ms buffers, and under three of the browser's 43 ms chunks
        for (buffer in listOf(64, 512, 4096)) {
            val d = EndOfSpeechDetector()
            d.run(pcm(60, LOUD), buffer)
            assertFalse("buffer $buffer", d.heardSpeech)
        }
    }

    @Test
    fun `the same audio gives the same answer in any buffer size, even one that splits samples`() {
        val audio = pcm(1_000, LOUD) + pcm(1_500, QUIET)
        for (buffer in listOf(1, 3, 511, 512, 8192)) assertEquals("buffer $buffer", Verdict.SPEECH_ENDED, EndOfSpeechDetector().run(audio, buffer))
    }

    @Test
    fun `it stops at the maximum if the noise never drops`() {
        val d = EndOfSpeechDetector()
        assertEquals(Verdict.KEEP_LISTENING, d.run(pcm(109_000, LOUD)))
        assertEquals(Verdict.SPEECH_ENDED, d.run(pcm(1_100, LOUD)))
    }
}

class Float32RecordingTest {
    private fun floats(bytes: ByteArray): FloatArray {
        val b = ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN).asFloatBuffer()
        return FloatArray(b.remaining()) { b.get() }
    }

    @Test
    fun `16-bit little-endian becomes float32 little-endian, as stt expects`() {
        val r = Float32Recording()
        r.add(byteArrayOf(0x00, 0x40, 0x00, 0xC0.toByte(), 0x00, 0x00, 0x00, 0x80.toByte(), 0xFF.toByte(), 0x7F), 10)
        assertArrayEquals(floatArrayOf(0.5f, -0.5f, 0f, -1f, 32767 / 32768f), floats(r.bytes()), 0.00001f)
        assertEquals("a whole number of float32s, or /api/stt refuses it", 0, r.bytes().size % 4)
    }

    @Test
    fun `a sample split across buffers stays whole`() {
        val r = Float32Recording()
        r.add(byteArrayOf(0x00), 1)
        r.add(byteArrayOf(0x40, 0x00), 2)
        r.add(byteArrayOf(0xC0.toByte()), 1)
        assertArrayEquals(floatArrayOf(0.5f, -0.5f), floats(r.bytes()), 0.00001f)
    }

    @Test
    fun `only the length given is read from the buffer`() {
        val r = Float32Recording()
        r.add(byteArrayOf(0x00, 0x40, 0x7F, 0x7F), 2)
        assertEquals(4, r.bytes().size)
    }

    @Test
    fun `it stops short of what HQ refuses`() {
        val r = Float32Recording()
        val second = pcm(1_000, LOUD)
        repeat(125) { r.add(second, second.size) }
        assertTrue(r.bytes().size <= RATE * 4 * 120)
    }
}

class WavClipTest {
    private fun wav(format: Int, bits: Int, rate: Int, channels: Int, data: ByteArray, extra: ByteArray = ByteArray(0)): ByteArray {
        val b = ByteBuffer.allocate(12 + extra.size + 24 + 8 + data.size).order(ByteOrder.LITTLE_ENDIAN)
        b.put("RIFF".toByteArray()).putInt(4 + extra.size + 24 + 8 + data.size).put("WAVE".toByteArray())
        b.put(extra)
        b.put("fmt ".toByteArray()).putInt(16).putShort(format.toShort()).putShort(channels.toShort()).putInt(rate)
            .putInt(rate * channels * bits / 8).putShort((channels * bits / 8).toShort()).putShort(bits.toShort())
        b.put("data".toByteArray()).putInt(data.size).put(data)
        return b.array()
    }

    private fun floatBytes(vararg v: Float) = ByteBuffer.allocate(v.size * 4).order(ByteOrder.LITTLE_ENDIAN).apply { v.forEach { putFloat(it) } }.array()

    @Test
    fun `Kokoro's 32-bit float WAV becomes 16-bit samples, clipped`() {
        val clip = WavClip.parse(wav(3, 32, 24_000, 1, floatBytes(0f, 0.5f, -0.5f, 1f, 2f, -2f)))!!
        assertEquals(24_000, clip.sampleRate)
        assertEquals(1, clip.channels)
        assertArrayEquals(shortArrayOf(0, 16383, -16383, 32767, 32767, -32767), clip.samples)
    }

    @Test
    fun `16-bit PCM passes through, past chunks it doesn't know`() {
        val list = "LIST".toByteArray() + byteArrayOf(3, 0, 0, 0) + byteArrayOf(1, 2, 3, 0) // odd length, padded
        val clip = WavClip.parse(wav(1, 16, 16_000, 2, byteArrayOf(0x01, 0x00, 0xFF.toByte(), 0xFF.toByte()), list))!!
        assertEquals(2, clip.channels)
        assertArrayEquals(shortArrayOf(1, -1), clip.samples)
    }

    @Test
    fun `a data chunk that claims more than arrived plays what did`() {
        val good = wav(1, 16, 16_000, 1, byteArrayOf(1, 0, 2, 0))
        val cut = good.copyOf(good.size - 2)
        assertArrayEquals(shortArrayOf(1), WavClip.parse(cut)!!.samples)
    }

    @Test
    fun `anything else is refused rather than played as noise`() {
        assertNull(WavClip.parse(ByteArray(0)))
        assertNull(WavClip.parse("""{"error":"neural voice disabled"}""".toByteArray()))
        assertNull(WavClip.parse(wav(1, 8, 16_000, 1, byteArrayOf(1, 2))))
        assertNull(WavClip.parse(wav(1, 16, 16_000, 6, byteArrayOf(1, 2))))
    }
}

class PairingTest {
    private val good = "https://mac.example-tailnet.ts.net"

    @Test
    fun `only HTTPS on a tailnet name may have the credential`() {
        assertTrue(HqAddress.allowed(good))
        assertTrue(HqAddress.allowed("$good:8443"))
        for (bad in listOf(
            "http://mac.example-tailnet.ts.net", // plain
            "http://100.100.1.2:4800",
            "https://100.100.1.2",
            "https://192.168.1.5:4800",
            "https://evil.example.com",
            "https://mac.ts.net.evil.com",
            "https://evilts.net",
            "https://user:pw@mac.example-tailnet.ts.net",
            "https://evil.example.com#.ts.net",
            "https://evil.example.com/.ts.net",
            "https://mac.example-tailnet.ts.net/path",
            "https://mac.example-tailnet.ts.net?x=1",
            "ftp://mac.example-tailnet.ts.net",
            "",
            "not a url",
        )) assertFalse(bad, HqAddress.allowed(bad))
    }

    @Test
    fun `a link is read, and refused unless all of it is right`() {
        val link = PairingLink.parse("garth-car://pair?url=https%3A%2F%2Fmac.example-tailnet.ts.net&code=ABCDEFGH23\n")
        assertEquals(PairingLink(good, "ABCDEFGH23"), link)
        for (bad in listOf(
            "garth-car://pair?url=https%3A%2F%2Fevil.example.com&code=ABCDEFGH23",
            "garth-car://pair?url=http%3A%2F%2Fmac.example-tailnet.ts.net&code=ABCDEFGH23",
            "garth-car://pair?url=https%3A%2F%2Fmac.example-tailnet.ts.net",
            "garth-car://pair?url=https%3A%2F%2Fmac.example-tailnet.ts.net&code=short",
            "garth-car://other?url=https%3A%2F%2Fmac.example-tailnet.ts.net&code=ABCDEFGH23",
            "https://mac.example-tailnet.ts.net/?code=ABCDEFGH23",
            "ABCDEFGH23",
            "",
        )) assertNull(bad, PairingLink.parse(bad))
    }
}
