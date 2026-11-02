package com.headquarters.garth.car.voice

import java.io.ByteArrayOutputStream
import kotlin.math.sqrt

/**
 * When an utterance ends, by the rules in apps/web/src/stt.ts: its thresholds are copied from there.
 *
 * The browser judges chunks of 2048 samples at its own rate, usually 48 kHz, so about 43 ms, and needs three loud ones to
 * call it speech. The car's microphone hands over far smaller buffers, and three of those would let a click count as
 * speech, so this judges windows of the same length whatever size the buffers are. Time is counted in samples, which keeps
 * it exact and testable.
 */
class EndOfSpeechDetector {
    enum class Verdict { KEEP_LISTENING, SPEECH_ENDED, NO_SPEECH }

    private var carry = -1 // the first byte of a sample split across two buffers
    private var windowSamples = 0
    private var windowSquares = 0.0
    private var samples = 0L
    private var lastVoiceSample = 0L
    private var voiced = 0

    /** The loudest window so far, 0 to 1. For logs when tuning: a level, never audio. */
    var peakRms = 0.0
        private set

    /** Whether there has been enough to call it speech. */
    val heardSpeech: Boolean get() = voiced >= VOICED_WINDOWS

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
            val value = sample / 32768.0
            windowSquares += value * value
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
        windowSamples = 0
        windowSquares = 0.0
        if (rms > peakRms) peakRms = rms
        if (rms > SPEECH_RMS) {
            voiced++
            lastVoiceSample = samples
        }
        return when {
            heardSpeech && samples - lastVoiceSample > END_PAUSE_MS * SAMPLE_RATE / 1000 -> Verdict.SPEECH_ENDED
            !heardSpeech && samples > NO_SPEECH_MS * SAMPLE_RATE / 1000 -> Verdict.NO_SPEECH
            samples > MAX_MS * SAMPLE_RATE / 1000 -> Verdict.SPEECH_ENDED
            else -> null
        }
    }

    companion object {
        const val SAMPLE_RATE = 16_000
        const val SPEECH_RMS = 0.012 // SPEECH_RMS in stt.ts: louder than this is speech
        const val END_PAUSE_MS = 1_300L // END_PAUSE_MS: this much quiet after speech ends the utterance
        const val NO_SPEECH_MS = 10_000L // NO_SPEECH_MS: give up if nothing is said
        const val MAX_MS = 110_000L // MAX_MS: HQ accepts two minutes
        const val VOICED_WINDOWS = 3 // "voiced >= 3" in stt.ts
        const val WINDOW_SAMPLES = 683 // 2048 samples at 48 kHz, in samples at 16 kHz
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
