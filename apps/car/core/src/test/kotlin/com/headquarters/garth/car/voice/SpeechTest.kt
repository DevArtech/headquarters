package com.headquarters.garth.car.voice

import com.headquarters.garth.car.voice.EndOfSpeechDetector.Verdict
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.Random
import kotlin.math.PI
import kotlin.math.exp
import kotlin.math.sin
import kotlin.math.sqrt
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

    private fun hidden() = EndOfSpeechDetector().apply { holdDropouts = true }

    @Test
    fun `with the panel hidden, ordinary quiet still ends it in 1300 ms`() {
        val d = hidden()
        d.run(pcm(1_000, LOUD))
        assertEquals(Verdict.KEEP_LISTENING, d.run(pcm(1_200, QUIET)))
        assertEquals(Verdict.SPEECH_ENDED, d.run(pcm(300, QUIET)))
        assertFalse(d.silenced)
    }

    @Test
    fun `with the panel hidden, a brief cut to zeros doesn't end the sentence`() {
        val d = hidden()
        d.run(pcm(1_000, LOUD))
        assertEquals(Verdict.KEEP_LISTENING, d.run(pcm(3_000, 0)))
        assertEquals(Verdict.KEEP_LISTENING, d.run(pcm(1_000, LOUD)))
        assertEquals(Verdict.KEEP_LISTENING, d.run(pcm(1_200, QUIET)))
        assertEquals(Verdict.SPEECH_ENDED, d.run(pcm(300, QUIET)))
        assertFalse(d.silenced)
    }

    @Test
    fun `with the panel hidden, cuts that keep coming back don't add up to gone`() {
        val d = hidden()
        d.run(pcm(1_000, LOUD))
        repeat(4) {
            assertEquals(Verdict.KEEP_LISTENING, d.run(pcm(3_000, 0)))
            assertEquals(Verdict.KEEP_LISTENING, d.run(pcm(500, LOUD)))
        }
    }

    @Test
    fun `with the panel hidden, zeros that last mean the mic has gone, and what was heard is sent`() {
        val d = hidden()
        d.run(pcm(1_000, LOUD))
        assertEquals(Verdict.KEEP_LISTENING, d.run(pcm(4_900, 0)))
        assertEquals(Verdict.SPEECH_ENDED, d.run(pcm(200, 0)))
        assertTrue(d.silenced)
    }

    @Test
    fun `zeros are never heard as speech carrying on, or as speech at all`() {
        val d = hidden()
        assertEquals(Verdict.KEEP_LISTENING, d.run(pcm(9_900, 0)))
        assertFalse(d.heardSpeech)
        assertEquals("nothing was heard, so there's nothing to send", Verdict.NO_SPEECH, d.run(pcm(200, 0)))
        assertFalse(d.silenced)
    }

    @Test
    fun `with the panel on screen, zeros are plain quiet, so a gated mic doesn't slow the turn down`() {
        val d = EndOfSpeechDetector()
        d.run(pcm(1_000, LOUD))
        assertEquals(Verdict.KEEP_LISTENING, d.run(pcm(1_200, 0)))
        assertEquals(Verdict.SPEECH_ENDED, d.run(pcm(300, 0)))
        assertFalse(d.silenced)
    }

    @Test
    fun `the maximum holds through a hidden mic that keeps cutting in and out`() {
        val d = hidden()
        var verdict = Verdict.KEEP_LISTENING
        var fed = 0L
        while (verdict == Verdict.KEEP_LISTENING && fed < 200_000) {
            verdict = d.run(pcm(1_000, LOUD))
            if (verdict == Verdict.KEEP_LISTENING) verdict = d.run(pcm(1_000, 0))
            fed += 2_000
        }
        assertEquals(Verdict.SPEECH_ENDED, verdict)
        assertTrue("stopped at $fed", fed in 110_000..112_000)
    }

    @Test
    fun `the levels come about once a second and count the zeros`() {
        val d = hidden()
        assertEquals(null, d.levelsEverySecond())
        d.run(pcm(500, LOUD))
        assertEquals(null, d.levelsEverySecond())
        d.run(pcm(600, 0))
        val line = d.levelsEverySecond()!!
        assertTrue(line, line.startsWith("peak rms 0.09")) // the high-pass takes a little off
        assertTrue(line, line.contains(", floor 0.0"))
        assertTrue(line, line.contains(" of 25 windows zero"))
        assertEquals(null, d.levelsEverySecond())
    }

    @Test
    fun `it stops at the maximum if the talking never pauses`() {
        val d = EndOfSpeechDetector()
        assertEquals(Verdict.KEEP_LISTENING, d.run(speech(109_000, 0.08)))
        assertEquals(Verdict.SPEECH_ENDED, d.run(speech(1_100, 0.08)))
    }

    // Turn signals and other ticks

    @Test
    fun `turn signal ticks alone are never speech`() {
        val d = EndOfSpeechDetector()
        val (verdict, at) = d.timed(ticks(12_000, background = 0.002))
        assertEquals(Verdict.NO_SPEECH, verdict)
        assertEquals(10_000.0, at, 100.0)
        assertFalse(d.heardSpeech)
        assertTrue("ignored ${d.ignoredBursts}", d.ignoredBursts >= 14)
    }

    @Test
    fun `speech and then ticks over silence ends 1300 ms after the speech`() {
        val d = EndOfSpeechDetector()
        assertEquals(Verdict.KEEP_LISTENING, d.run(speech(2_000, 0.08)))
        assertTrue(d.heardSpeech)
        val (verdict, at) = d.timed(ticks(10_000, background = 0.0))
        assertEquals(Verdict.SPEECH_ENDED, verdict)
        assertEquals(1_300.0, at, 150.0)
    }

    @Test
    fun `speech and then ticks over road noise ends 1300 ms after the speech too`() {
        val d = EndOfSpeechDetector()
        assertEquals(Verdict.KEEP_LISTENING, d.run(road(2_000, 0.006) mix speech(2_000, 0.08)))
        val (verdict, at) = d.timed(road(10_000, 0.006) mix ticks(10_000, background = 0.0))
        assertEquals(Verdict.SPEECH_ENDED, verdict)
        assertEquals(1_300.0, at, 150.0)
    }

    @Test
    fun `ticks that start mid-sentence don't hold the turn open once the talking stops`() {
        val d = EndOfSpeechDetector()
        d.run(speech(1_500, 0.08) mix ticks(1_500, background = 0.0))
        val (verdict, at) = d.timed(ticks(10_000, background = 0.0, startMillis = 1_500))
        assertEquals(Verdict.SPEECH_ENDED, verdict)
        assertEquals(1_300.0, at, 350.0) // a tick just after the last word can add a window or two
    }

    @Test
    fun `road noise louder than the old threshold settles into the floor, so ticks over it still end the turn`() {
        val d = EndOfSpeechDetector()
        d.run(road(2_000, 0.02) mix speech(2_000, 0.1))
        assertTrue(d.heardSpeech)
        val (verdict, at) = d.timed(road(20_000, 0.02) mix ticks(20_000, background = 0.0))
        assertEquals(Verdict.SPEECH_ENDED, verdict)
        assertTrue("ended after $at ms", at < 6_000)
    }

    @Test
    fun `continuous talking keeps it open, even over ticks`() {
        val d = EndOfSpeechDetector()
        assertEquals(Verdict.KEEP_LISTENING, d.run(speech(8_000, 0.06) mix ticks(8_000, background = 0.0)))
        assertTrue(d.heardSpeech)
    }

    @Test
    fun `soft, choppy talking still counts and keeps it open`() {
        val d = EndOfSpeechDetector()
        // loud enough for only about half of each syllable, with the rest under the threshold
        assertEquals(Verdict.KEEP_LISTENING, d.run(road(6_000, 0.003) mix speech(6_000, 0.03)))
        assertTrue(d.heardSpeech)
        val (verdict, at) = d.timed(road(3_000, 0.003))
        assertEquals(Verdict.SPEECH_ENDED, verdict)
        assertTrue("ended after $at ms", at in 1_000.0..1_500.0) // the last syllable fades out before the end
    }

    @Test
    fun `slow talking with long gaps between words isn't cut off`() {
        val d = EndOfSpeechDetector()
        repeat(6) {
            assertEquals("word $it", Verdict.KEEP_LISTENING, d.run(speech(350, 0.05)))
            assertEquals("gap $it", Verdict.KEEP_LISTENING, d.run(pcm(900, QUIET)))
        }
        assertTrue(d.heardSpeech)
    }

    @Test
    fun `a short yes counts as speech and is sent`() {
        val d = EndOfSpeechDetector()
        assertEquals(Verdict.KEEP_LISTENING, d.run(pcm(800, QUIET)))
        assertEquals(Verdict.KEEP_LISTENING, d.run(speech(300, 0.05)))
        assertTrue(d.heardSpeech)
        val (verdict, at) = d.timed(pcm(3_000, QUIET))
        assertEquals(Verdict.SPEECH_ENDED, verdict)
        assertEquals(1_300.0, at, 150.0)
    }

    @Test
    fun `a soft yes over road noise counts as well`() {
        val d = EndOfSpeechDetector()
        d.run(road(800, 0.004))
        d.run(road(300, 0.004) mix speech(300, 0.04))
        assertTrue(d.heardSpeech)
    }
}

/** A speech-like sound: three tones from 220 Hz to 1.5 kHz, rising and falling about four times a second. [level] is its loudest rms. */
private fun speech(millis: Long, level: Double): ByteArray = signal(millis) { t ->
    val envelope = 0.55 + 0.45 * sin(2 * PI * 4.0 * t)
    val tones = sin(2 * PI * 220.0 * t) + 0.7 * sin(2 * PI * 660.0 * t) + 0.5 * sin(2 * PI * 1500.0 * t)
    level * envelope * tones / sqrt((1.0 + 0.49 + 0.25) / 2)
}

/** Turn signal ticks at 1.5 a second: 30 ms of loud broadband noise, decaying, then [background] noise until the next. */
private fun ticks(millis: Long, background: Double, startMillis: Long = 0): ByteArray {
    val random = Random(7)
    val period = 1.0 / 1.5
    return signal(millis) { t ->
        val since = (t + startMillis / 1000.0) % period
        val tick = if (since < 0.030) 0.5 * exp(-since / 0.010) * random.nextGaussian() else 0.0
        tick + background * random.nextGaussian()
    }
}

/** Road noise: mostly rumble under 200 Hz, with some hiss. [level] is roughly its rms. */
private fun road(millis: Long, level: Double): ByteArray {
    val random = Random(11)
    var rumble = 0.0
    return signal(millis) {
        rumble = 0.97 * rumble + 0.03 * random.nextGaussian() * 8
        level * (0.8 * rumble + 0.6 * random.nextGaussian())
    }
}

/** 16-bit little-endian PCM from a function of time in seconds, clipped. */
private fun signal(millis: Long, at: (Double) -> Double): ByteArray {
    val n = (millis * RATE / 1000).toInt()
    val out = ByteBuffer.allocate(n * 2).order(ByteOrder.LITTLE_ENDIAN)
    repeat(n) { i -> out.putShort((at(i.toDouble() / RATE).coerceIn(-1.0, 1.0) * 32767).toInt().toShort()) }
    return out.array()
}

/** Two sounds at once, sample by sample, as long as the longer. */
private infix fun ByteArray.mix(other: ByteArray): ByteArray {
    val a = ByteBuffer.wrap(this).order(ByteOrder.LITTLE_ENDIAN).asShortBuffer()
    val b = ByteBuffer.wrap(other).order(ByteOrder.LITTLE_ENDIAN).asShortBuffer()
    val n = maxOf(a.remaining(), b.remaining())
    val out = ByteBuffer.allocate(n * 2).order(ByteOrder.LITTLE_ENDIAN)
    repeat(n) { i ->
        val sum = (if (i < a.limit()) a.get(i).toInt() else 0) + (if (i < b.limit()) b.get(i).toInt() else 0)
        out.putShort(sum.coerceIn(-32768, 32767).toShort())
    }
    return out.array()
}

/** Like [run], and how far into this audio the verdict came, in ms. */
private fun EndOfSpeechDetector.timed(audio: ByteArray, buffer: Int = 512): Pair<Verdict, Double> {
    var at = 0
    while (at < audio.size) {
        val end = minOf(at + buffer, audio.size)
        val chunk = audio.copyOfRange(at, end)
        val v = feed(chunk, chunk.size)
        if (v != Verdict.KEEP_LISTENING) return v to end / 2 * 1000.0 / RATE
        at = end
    }
    return Verdict.KEEP_LISTENING to audio.size / 2 * 1000.0 / RATE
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
