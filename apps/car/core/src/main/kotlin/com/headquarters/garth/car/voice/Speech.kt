package com.headquarters.garth.car.voice

import java.io.ByteArrayOutputStream
import kotlin.math.sqrt

/**
 * When an utterance ends. The starting thresholds are copied from apps/web/src/stt.ts, with changes for the car.
 *
 * It judges windows of 683 samples, about 43 ms, as the browser does, whatever size the mic's buffers are. Time is
 * counted in samples, which keeps it exact and testable.
 *
 * A turn signal's tick, a seatbelt chime or a door click is loud, but over within a window or two. So a window only
 * counts as speech once at least [MIN_LOUD_WINDOWS] of the last [RECENT_WINDOWS] were loud: about 170 ms of sound within
 * 340 ms, so choppy speech still counts. A shorter burst is ignored: it isn't speech and doesn't hold the pause open,
 * and ticks one or two a second are too far apart to add up. Even a short "yes" lasts longer than that. Only the decision waits: every buffer is still recorded from the start.
 *
 * Loud means over [SPEECH_RMS] after a high-pass at about 200 Hz, which drops most road rumble and keeps speech. It also
 * means clearly over the noise floor, which falls quickly in any lull and rises only slowly, so steady noise louder than
 * [SPEECH_RMS] stops counting as speech after a few seconds, while speech, with its gaps between syllables, keeps the
 * floor low.
 *
 * Exact zeros aren't quiet. A real mic always has some noise, so a window of nothing but zeros means the input was cut, as
 * Android may do while the panel is hidden. See [holdDropouts].
 */
class EndOfSpeechDetector {
    enum class Verdict { KEEP_LISTENING, SPEECH_ENDED, NO_SPEECH }

    private var carry = -1 // the first byte of a sample split across two buffers
    private var windowSamples = 0
    private var windowSquares = 0.0 // of the filtered signal
    private var windowZeros = true // every raw sample in the window was zero
    private var lastIn = 0.0 // the high-pass filter's state
    private var lastOut = 0.0
    private var samples = 0L
    private var lastVoiceSample = 0L
    private var recent = 0 // the last RECENT_WINDOWS windows, a bit each, set if loud, newest lowest
    private var inBurst = false
    private var burstWasSpeech = false
    private var deadSamples = 0L
    private var levelSamples = 0
    private var levelPeak = 0.0
    private var levelWindows = 0
    private var levelZeros = 0

    /**
     * Set while the panel is hidden. A dropout of zeros then doesn't count as the operator pausing, so a brief cut at the shift
     * can't end their sentence. If it lasts [SILENCED_MS] the mic is taken to be gone and what was heard is sent. Not while the
     * panel shows: some cars may gate a quiet mic to zeros, and that mustn't slow down the end of every turn.
     */
    var holdDropouts = false

    /** Whether the recording ended because the input went dead. */
    var silenced = false
        private set

    /** The loudest window so far, 0 to 1, after the filter. For logs when tuning: a level, never audio. */
    var peakRms = 0.0
        private set

    /** The noise floor now, 0 to 1. For logs. */
    var noiseFloor = FLOOR_START
        private set

    /** Loud bursts too short to be speech, such as a turn signal's ticks. For logs. */
    var ignoredBursts = 0
        private set

    /** What a window must be over to be loud, now. */
    val threshold: Double get() = maxOf(SPEECH_RMS, noiseFloor * NOISE_MARGIN)

    /** Whether there has been enough to call it speech. */
    var heardSpeech = false
        private set

    fun feed(pcm: ByteArray, length: Int): Verdict {
        var i = 0
        var verdict = Verdict.KEEP_LISTENING
        while (i < length) {
            val low: Int
            if (carry >= 0) {
                low = carry
                carry = -1
            } else {
                low = pcm[i++].toInt() and 0xff
            }
            if (i >= length) {
                carry = low
                break
            }
            val sample = (pcm[i++].toInt() shl 8) or low
            if (sample != 0) windowZeros = false
            val value = sample / 32768.0
            val filtered = HIGH_PASS * (lastOut + value - lastIn)
            lastIn = value
            lastOut = filtered
            windowSquares += filtered * filtered
            samples++
            if (++windowSamples == WINDOW_SAMPLES) {
                closeWindow()?.let { verdict = it }
                if (verdict != Verdict.KEEP_LISTENING) return verdict
            }
        }
        return verdict
    }

    private fun closeWindow(): Verdict? {
        val rms = sqrt(windowSquares / windowSamples)
        val zeros = windowZeros
        windowSamples = 0
        windowSquares = 0.0
        windowZeros = true
        if (rms > peakRms) peakRms = rms
        levelSamples += WINDOW_SAMPLES
        levelWindows++
        if (zeros) levelZeros++
        if (rms > levelPeak) levelPeak = rms
        if (zeros && holdDropouts) {
            deadSamples += WINDOW_SAMPLES
            lastVoiceSample += WINDOW_SAMPLES // no signal isn't a pause, so the clock on the pause stands still
            if (heardSpeech && deadSamples > SILENCED_MS * SAMPLE_RATE / 1000) {
                silenced = true
                return Verdict.SPEECH_ENDED
            }
        } else {
            deadSamples = 0
        }
        val loud = !zeros && rms > threshold // against the floor before this window moves it
        noiseFloor = if (rms < noiseFloor) {
            maxOf(FLOOR_MIN, noiseFloor + (rms - noiseFloor) * FLOOR_FALL)
        } else {
            minOf(rms, noiseFloor * FLOOR_RISE)
        }
        recent = ((recent shl 1) or (if (loud) 1 else 0)) and RECENT_MASK
        if (loud && Integer.bitCount(recent) >= MIN_LOUD_WINDOWS) {
            heardSpeech = true
            lastVoiceSample = samples
            burstWasSpeech = true
        }
        if (recent == 0) {
            if (inBurst && !burstWasSpeech) ignoredBursts++
            inBurst = false
            burstWasSpeech = false
        } else {
            inBurst = true
        }
        return when {
            // not on a loud window: it may be the start of a word that's yet to count, and a tick only waits a window or two
            heardSpeech && !loud && samples - lastVoiceSample > END_PAUSE_MS * SAMPLE_RATE / 1000 -> Verdict.SPEECH_ENDED
            !heardSpeech && samples > NO_SPEECH_MS * SAMPLE_RATE / 1000 -> Verdict.NO_SPEECH
            samples > MAX_MS * SAMPLE_RATE / 1000 -> Verdict.SPEECH_ENDED
            else -> null
        }
    }

    /** About once a second, the level and how much of it was zeros, for telling a cut mic from a quiet one in the car. Null in between. */
    fun levelsEverySecond(): String? {
        if (levelSamples < SAMPLE_RATE) return null
        val line = "peak rms ${"%.4f".format(levelPeak)}, floor ${"%.4f".format(noiseFloor)}, $levelZeros of $levelWindows windows zero"
        levelSamples = 0
        levelPeak = 0.0
        levelWindows = 0
        levelZeros = 0
        return line
    }

    companion object {
        const val SAMPLE_RATE = 16_000
        const val SPEECH_RMS = 0.012 // SPEECH_RMS in stt.ts: louder than this is speech
        const val END_PAUSE_MS = 1_300L // END_PAUSE_MS: this much quiet after speech ends the utterance
        const val NO_SPEECH_MS = 10_000L // NO_SPEECH_MS: give up if nothing is said
        const val MAX_MS = 110_000L // MAX_MS: HQ accepts two minutes
        const val SILENCED_MS = 5_000L // zeros for this long with the panel hidden: the mic has gone, so send what was heard
        const val WINDOW_SAMPLES = 683 // 2048 samples at 48 kHz, in samples at 16 kHz
        const val MIN_LOUD_WINDOWS = 4 // about 170 ms of loud...
        const val RECENT_WINDOWS = 8 // ...within about 340 ms, before it counts as speech; a tick lasts a window or two
        private const val RECENT_MASK = 0xff // RECENT_WINDOWS bits
        const val NOISE_MARGIN = 2.5 // loud is this far over the noise floor
        const val FLOOR_START = SPEECH_RMS / NOISE_MARGIN
        const val FLOOR_MIN = 0.0005
        const val FLOOR_FALL = 0.5 // of the way down to a quieter window, each window
        const val FLOOR_RISE = 1.02 // each window at most, about 1.6 times a second

        /** A one-pole high-pass at about 200 Hz: RC / (RC + dt). */
        private val HIGH_PASS: Double = (1.0 / (2 * Math.PI * 200.0)).let { rc -> rc / (rc + 1.0 / SAMPLE_RATE) }
    }
}

/**
 * What the microphone heard, as /api/stt wants it: 16 kHz mono float32, little-endian, each sample from -1 up to 1. Takes
 * 16-bit little-endian PCM in buffers of any size, including ones that split a sample.
 */
class Float32Recording {
    private val out = ByteArrayOutputStream(64 * 1024)
    private var carry = -1

    /** Whether the recording is full: HQ refuses anything over two minutes, and the detector ends well before. */
    private val full: Boolean get() = out.size() >= MAX_BYTES

    @Synchronized
    fun add(pcm: ByteArray, length: Int) {
        var i = 0
        while (i < length && !full) {
            val low: Int
            if (carry >= 0) {
                low = carry
                carry = -1
            } else {
                low = pcm[i++].toInt() and 0xff
            }
            if (i >= length) {
                carry = low
                break
            }
            val sample = (pcm[i++].toInt() shl 8) or low
            val bits = (sample / 32768f).toRawBits()
            out.write(bits and 0xff)
            out.write((bits shr 8) and 0xff)
            out.write((bits shr 16) and 0xff)
            out.write((bits shr 24) and 0xff)
        }
    }

    @Synchronized
    fun bytes(): ByteArray = out.toByteArray()

    private companion object {
        const val MAX_BYTES = EndOfSpeechDetector.SAMPLE_RATE * 4 * 118
    }
}

/** A WAV file from /api/tts, as 16-bit samples for AudioTrack, whichever of 16-bit or 32-bit float it came in. */
class WavClip private constructor(val sampleRate: Int, val channels: Int, val samples: ShortArray) {
    companion object {
        private const val PCM = 1
        private const val FLOAT = 3
        private const val EXTENSIBLE = 0xfffe

        /** Null if this isn't a WAV file it can play. */
        fun parse(wav: ByteArray): WavClip? {
            fun text(at: Int) = String(wav, at, 4, Charsets.ISO_8859_1)
            fun u16(at: Int) = (wav[at].toInt() and 0xff) or ((wav[at + 1].toInt() and 0xff) shl 8)
            fun u32(at: Int) = u16(at).toLong() or (u16(at + 2).toLong() shl 16)
            if (wav.size < 12 || text(0) != "RIFF" || text(8) != "WAVE") return null

            var format = -1
            var channels = 0
            var rate = 0
            var bits = 0
            var at = 12
            while (at + 8 <= wav.size) {
                val id = text(at)
                val size = u32(at + 4)
                val body = at + 8
                if (id == "fmt " && size >= 16 && body + 16 <= wav.size) {
                    format = u16(body)
                    channels = u16(body + 2)
                    rate = u32(body + 4).toInt()
                    bits = u16(body + 14)
                    if (format == EXTENSIBLE && size >= 26 && body + 26 <= wav.size) format = u16(body + 24)
                } else if (id == "data") {
                    if (channels !in 1..2 || rate <= 0) return null
                    val length = minOf(size, (wav.size - body).toLong()).toInt()
                    val samples = convert(wav, body, length, format, bits) ?: return null
                    return WavClip(rate, channels, samples)
                }
                at = (body + size + size % 2).coerceAtMost(Int.MAX_VALUE.toLong()).toInt()
            }
            return null
        }

        private fun convert(wav: ByteArray, from: Int, length: Int, format: Int, bits: Int): ShortArray? = when {
            format == PCM && bits == 16 -> ShortArray(length / 2) { i ->
                val p = from + i * 2
                (((wav[p + 1].toInt()) shl 8) or (wav[p].toInt() and 0xff)).toShort()
            }
            format == FLOAT && bits == 32 -> ShortArray(length / 4) { i ->
                val p = from + i * 4
                val raw = (wav[p].toInt() and 0xff) or ((wav[p + 1].toInt() and 0xff) shl 8) or
                    ((wav[p + 2].toInt() and 0xff) shl 16) or (wav[p + 3].toInt() shl 24)
                (Float.fromBits(raw).coerceIn(-1f, 1f) * Short.MAX_VALUE).toInt().toShort()
            }
            else -> null
        }
    }
}
