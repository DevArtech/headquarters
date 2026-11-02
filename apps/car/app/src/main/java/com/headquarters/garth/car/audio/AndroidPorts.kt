package com.headquarters.garth.car.audio

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioDeviceInfo
import android.media.AudioFocusRequest
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioTrack
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import android.util.Log
import com.headquarters.garth.car.voice.AudioFocusGate
import com.headquarters.garth.car.voice.Cancellable
import com.headquarters.garth.car.voice.ErrorVoice
import com.headquarters.garth.car.voice.ReplyAudio
import com.headquarters.garth.car.voice.ReplyPlayer
import com.headquarters.garth.car.voice.Scheduler
import com.headquarters.garth.car.voice.StreamedReply
import com.headquarters.garth.car.voice.ToneCues
import com.headquarters.garth.car.voice.TurnError
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread
import kotlin.math.PI
import kotlin.math.min
import kotlin.math.sin

private const val TAG = "GarthCar"
private const val TONE_TAG = "GarthTone" // adb logcat -s GarthTone: how each cue reached the car

/** Everything the panel plays, and the focus it asks for, is the same kind of audio, so it all takes one route to the car. */
private val SPEECH_ATTRIBUTES: AudioAttributes = AudioAttributes.Builder()
    .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
    .setUsage(AudioAttributes.USAGE_ASSISTANT)
    .build()

/**
 * Silence played before anything audible. The head unit run didn't sound 150 ms tones, and a stream to the car that's slow to
 * open would swallow the start of anything played into it. Whether that was the cause is for the logs below to show.
 */
private const val LEAD_IN_MILLIS = 300

class MainThreadScheduler : Scheduler {
    private val handler = Handler(Looper.getMainLooper())

    override fun schedule(delayMillis: Long, task: () -> Unit): Cancellable {
        val runnable = Runnable(task)
        handler.postDelayed(runnable, delayMillis)
        return Cancellable { handler.removeCallbacks(runnable) }
    }
}

/**
 * Exclusive transient focus, as the car microphone guide requires before recording. It pauses the
 * operator's music for the turn, which is what they want.
 */
class AndroidAudioFocus(context: Context) : AudioFocusGate {
    private val audioManager = context.getSystemService(AudioManager::class.java)
    private var request: AudioFocusRequest? = null

    override fun acquire(onLost: () -> Unit): Boolean {
        val newRequest = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_EXCLUSIVE)
            .setAudioAttributes(SPEECH_ATTRIBUTES)
            .setOnAudioFocusChangeListener { change ->
                Log.i(TONE_TAG, "focus change $change")
                if (change == AudioManager.AUDIOFOCUS_LOSS || change == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT) {
                    onLost()
                }
            }
            .build()
        val granted = audioManager?.requestAudioFocus(newRequest) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED
        Log.i(TONE_TAG, "focus ${if (granted) "granted" else "refused"} at ${SystemClock.elapsedRealtime()}")
        request = if (granted) newRequest else null
        return granted
    }

    override fun release() {
        request?.let { audioManager?.abandonAudioFocusRequest(it) }
        request = null
    }
}

/**
 * One beep when listening starts, two when it stops, played as ordinary speech audio with a lead-in. A failure here must not
 * stop the panel. Each cue logs what the phone's side can see: whether the track started, when its first frame was consumed,
 * which output it was routed to and how far it got. That can't prove what reached the car's speakers, only what left the phone.
 */
class AudioTrackCues(context: Context) : ToneCues {
    private val audioManager = context.getSystemService(AudioManager::class.java)
    private val handler = Handler(Looper.getMainLooper())
    private val start = cue(listOf(Beep(880.0, START_BEEP_MILLIS)))
    private val stop = cue(listOf(Beep(660.0, STOP_BEEP_MILLIS), Beep(0.0, STOP_GAP_MILLIS), Beep(660.0, STOP_BEEP_MILLIS)))
    private var playing: AudioTrack? = null

    /** The lead-in, the beep, and a little longer: the car's mic mustn't hear the cue as the operator's first word. */
    override val startCueMillis: Long = (LEAD_IN_MILLIS + START_BEEP_MILLIS + MIC_TAIL_MILLIS).toLong()

    override fun listeningStarted() = play("start", start)

    override fun listeningStopped() = play("stop", stop)

    private class Beep(val hertz: Double, val millis: Int)

    private fun cue(beeps: List<Beep>): ShortArray {
        val silence = LEAD_IN_MILLIS * RATE / 1000
        val total = silence + beeps.sumOf { it.millis * RATE / 1000 }
        val out = ShortArray(total)
        var at = silence
        for (beep in beeps) {
            val n = beep.millis * RATE / 1000
            if (beep.hertz > 0) {
                val fade = min(n / 2, RATE / 200) // 5 ms each end, so it doesn't click
                for (i in 0 until n) {
                    val envelope = min(1.0, min(i, n - 1 - i).toDouble() / fade)
                    out[at + i] = (sin(2 * PI * beep.hertz * i / RATE) * envelope * LOUDNESS * Short.MAX_VALUE).toInt().toShort()
                }
            }
            at += n
        }
        return out
    }

    private fun play(name: String, samples: ShortArray) {
        try {
            playing?.release()
            val track = AudioTrack.Builder()
                .setAudioAttributes(SPEECH_ATTRIBUTES)
                .setAudioFormat(AudioFormat.Builder().setEncoding(AudioFormat.ENCODING_PCM_16BIT).setSampleRate(RATE).setChannelMask(AudioFormat.CHANNEL_OUT_MONO).build())
                .setBufferSizeInBytes(samples.size * 2)
                .setTransferMode(AudioTrack.MODE_STATIC)
                .build()
            playing = track
            track.write(samples, 0, samples.size)
            val began = SystemClock.elapsedRealtime()
            track.play()
            val volume = audioManager?.getStreamVolume(AudioManager.STREAM_MUSIC)
            Log.i(TONE_TAG, "$name cue: play() at $began, state ${track.playState}, music volume $volume, ${samples.size * 1000 / RATE} ms long with ${LEAD_IN_MILLIS} ms lead-in")
            watch(name, track, began, samples.size)
        } catch (e: RuntimeException) {
            Log.w(TONE_TAG, "$name cue couldn't play", e)
        }
    }

    /** Polls the track, so that the log shows the delay before the first frame moved: the "slow to open" theory, measured. */
    private fun watch(name: String, track: AudioTrack, began: Long, frames: Int) {
        var firstFrameLogged = false
        val poll = object : Runnable {
            override fun run() {
                if (playing !== track) return
                val head = try {
                    track.playbackHeadPosition
                } catch (e: IllegalStateException) {
                    return
                }
                val elapsed = SystemClock.elapsedRealtime() - began
                if (head > 0 && !firstFrameLogged) {
                    firstFrameLogged = true
                    val device: AudioDeviceInfo? = track.routedDevice
                    Log.i(TONE_TAG, "$name cue: first frame after $elapsed ms, routed to type ${device?.type} \"${device?.productName}\"")
                }
                if (head >= frames || elapsed > WATCH_MILLIS) {
                    Log.i(TONE_TAG, "$name cue: head $head of $frames frames after $elapsed ms, underruns ${track.underrunCount}${if (head == 0) " (NOTHING PLAYED)" else ""}")
                    return
                }
                handler.postDelayed(this, POLL_MILLIS)
            }
        }
        handler.postDelayed(poll, POLL_MILLIS)
    }

    fun close() {
        playing?.release()
        playing = null
    }

    private companion object {
        const val RATE = 24_000
        const val START_BEEP_MILLIS = 300
        const val STOP_BEEP_MILLIS = 160
        const val STOP_GAP_MILLIS = 80
        const val MIC_TAIL_MILLIS = 150
        const val LOUDNESS = 0.35
        const val POLL_MILLIS = 25L
        const val WATCH_MILLIS = 3_000L
    }
}

/**
 * The phone's own text-to-speech. It needs nothing from Headquarters, so it can say that Headquarters can't be reached. It's
 * also the fallback for a sentence Kokoro couldn't make. Its voice isn't G.A.R.T.H.'s, and if the phone has no voice data, it
 * stays silent and the amber orb is all there is.
 */
class DeviceVoice(context: Context) : ErrorVoice {
    private val main = Handler(Looper.getMainLooper())
    private val callbacks = mutableMapOf<String, () -> Unit>()
    private var ready = false
    private var nextId = 0
    private val engine: TextToSpeech = TextToSpeech(context.applicationContext) { status ->
        ready = status == TextToSpeech.SUCCESS
        if (!ready) Log.w(TAG, "The phone's text-to-speech isn't available; errors will be silent")
    }.apply {
        setAudioAttributes(SPEECH_ATTRIBUTES)
        setOnUtteranceProgressListener(object : UtteranceProgressListener() {
            override fun onStart(utteranceId: String) = Unit
            override fun onDone(utteranceId: String) = finish(utteranceId)

            @Deprecated("The older form the library still requires")
            override fun onError(utteranceId: String) = finish(utteranceId)
            override fun onStop(utteranceId: String, interrupted: Boolean) = finish(utteranceId)
        })
    }

    private fun finish(id: String) {
        main.post { callbacks.remove(id)?.invoke() }
    }

    override fun say(error: TurnError, onDone: () -> Unit) = speak(error.spoken.orEmpty(), onDone)

    /** Call on the main thread. [onDone] runs there, within a bound however the engine behaves. */
    fun speak(text: String, onDone: () -> Unit) {
        if (!ready || text.isBlank()) {
            main.post { onDone() }
            return
        }
        val id = "garth-${nextId++}"
        callbacks[id] = onDone
        if (engine.speak(text, TextToSpeech.QUEUE_FLUSH, null, id) != TextToSpeech.SUCCESS) {
            finish(id)
            return
        }
        // an engine that never reports back mustn't hold the operator's music paused
        main.postDelayed({ finish(id) }, 2_000L + text.length * 120L)
    }

    /** From a background thread: blocks until the words are said or stop. */
    fun speakBlocking(text: String) {
        val done = CountDownLatch(1)
        main.post { speak(text) { done.countDown() } }
        done.await(2_000L + text.length * 150L, TimeUnit.MILLISECONDS)
    }

    override fun stop() {
        callbacks.clear() // whoever said "stop" no longer wants to hear about it
        if (ready) engine.stop()
    }

    fun close() {
        stop()
        engine.shutdown()
    }
}

/**
 * G.A.R.T.H.'s voice: Kokoro's WAV from /api/tts, a sentence at a time, into one stream to the car. It starts with the same
 * lead-in as the cues, so a slow stream doesn't lose the first word.
 */
class AudioTrackReplyPlayer(private val fallback: DeviceVoice) : ReplyPlayer {
    private val main = Handler(Looper.getMainLooper())

    private class Playback {
        @Volatile var stopped = false
        @Volatile var track: AudioTrack? = null
    }

    private var current: Playback? = null

    override fun play(reply: ReplyAudio, onFinished: () -> Unit, onFailed: (TurnError) -> Unit) {
        stop()
        val stream = reply as? StreamedReply ?: return onFailed(TurnError.GENERIC)
        val playback = Playback()
        current = playback
        thread(name = "reply-player") {
            val outcome = try {
                playAll(stream, playback)
            } catch (e: RuntimeException) {
                Log.w(TAG, "Reply playback failed", e)
                TurnError.GENERIC
            } finally {
                playback.track?.let { release(it) }
                playback.track = null
            }
            main.post {
                if (playback.stopped) return@post
                if (outcome == null) onFinished() else onFailed(outcome)
            }
        }
    }

    /** Null when it played to the end, or was stopped. */
    private fun playAll(stream: StreamedReply, playback: Playback): TurnError? {
        var rate = 0
        var channels = 0
        var written = 0L
        while (!playback.stopped) {
            when (val next = stream.next(BETWEEN_SENTENCES_MILLIS)) {
                is StreamedReply.Next.End -> {
                    drain(playback, written)
                    return null
                }
                is StreamedReply.Next.Failed -> {
                    drain(playback, written)
                    return next.error
                }
                is StreamedReply.Next.Play -> when (val part = next.part) {
                    is StreamedReply.Part.Words -> {
                        drain(playback, written)
                        playback.track?.let { release(it) }
                        playback.track = null
                        rate = 0
                        written = 0
                        if (!playback.stopped) fallback.speakBlocking(part.text)
                    }
                    is StreamedReply.Part.Clip -> {
                        val clip = part.clip
                        if (playback.track == null || clip.sampleRate != rate || clip.channels != channels) {
                            drain(playback, written)
                            playback.track?.let { release(it) }
                            rate = clip.sampleRate
                            channels = clip.channels
                            written = 0
                            val track = newTrack(rate, channels)
                            playback.track = track
                            if (playback.stopped) return null
                            track.play()
                            val silence = ShortArray(LEAD_IN_MILLIS * rate * channels / 1000)
                            if (!writeAll(track, silence, playback)) return if (playback.stopped) null else TurnError.GENERIC
                            written += silence.size / channels
                        }
                        val track = playback.track ?: return null
                        if (!writeAll(track, clip.samples, playback)) return if (playback.stopped) null else TurnError.GENERIC
                        written += clip.samples.size / channels
                    }
                }
            }
        }
        return null
    }

    /** Without blocking in the write, so that stop() takes effect at once: a paused track would hold a blocking write for good. */
    private fun writeAll(track: AudioTrack, samples: ShortArray, playback: Playback): Boolean {
        var at = 0
        while (at < samples.size) {
            if (playback.stopped) return false
            val n = track.write(samples, at, samples.size - at, AudioTrack.WRITE_NON_BLOCKING)
            when {
                n > 0 -> at += n
                n == 0 -> Thread.sleep(10)
                else -> {
                    Log.w(TAG, "The audio track refused its samples: $n")
                    return false
                }
            }
        }
        return true
    }

    /** Let what was written finish. AudioTrack.stop() plays out what's buffered, and the head position says when it has. */
    private fun drain(playback: Playback, frames: Long) {
        val track = playback.track ?: return
        if (playback.stopped) return
        try {
            // While it's still playing: once stopped, a finished track's head position can go back to zero, which
            // would leave this waiting out the whole limit after the voice has already ended.
            val started = SystemClock.elapsedRealtime()
            val limit = frames * 1000 / track.sampleRate + 2_000
            while (!playback.stopped && track.playbackHeadPosition.toLong() and 0xffffffffL < frames && SystemClock.elapsedRealtime() - started < limit) {
                Thread.sleep(20)
            }
            Log.i(TAG, "reply audio drained in ${SystemClock.elapsedRealtime() - started} ms (limit $limit)")
            track.stop()
        } catch (e: IllegalStateException) {
            Log.d(TAG, "The track went before it finished")
        }
    }

    private fun newTrack(rate: Int, channels: Int): AudioTrack {
        val mask = if (channels == 2) AudioFormat.CHANNEL_OUT_STEREO else AudioFormat.CHANNEL_OUT_MONO
        val min = AudioTrack.getMinBufferSize(rate, mask, AudioFormat.ENCODING_PCM_16BIT)
        return AudioTrack.Builder()
            .setAudioAttributes(SPEECH_ATTRIBUTES)
            .setAudioFormat(AudioFormat.Builder().setEncoding(AudioFormat.ENCODING_PCM_16BIT).setSampleRate(rate).setChannelMask(mask).build())
            .setBufferSizeInBytes(maxOf(min, rate * channels / 2))
            .setTransferMode(AudioTrack.MODE_STREAM)
            .build()
    }

    private fun release(track: AudioTrack) {
        try {
            track.release()
        } catch (e: RuntimeException) {
            Log.d(TAG, "The track was already released")
        }
    }

    override fun stop() {
        val playback = current ?: return
        current = null
        playback.stopped = true
        fallback.stop()
        // the player's thread may be blocked writing; pausing and flushing lets it go, and it releases the track itself
        try {
            playback.track?.apply {
                pause()
                flush()
            }
        } catch (e: IllegalStateException) {
            Log.d(TAG, "The track had already gone")
        }
    }

    private companion object {
        const val BETWEEN_SENTENCES_MILLIS = 90_000L // G.A.R.T.H. may be working between sentences, but not for ever with the music paused
    }
}
