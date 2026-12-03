package com.headquarters.garth.car.audio

import android.content.Context
import android.media.AudioAttributes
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
import com.headquarters.garth.car.CarTrace
import com.headquarters.garth.car.voice.AudioFocusGate
import com.headquarters.garth.car.voice.Cancellable
import com.headquarters.garth.car.voice.ErrorVoice
import com.headquarters.garth.car.voice.FocusUse
import com.headquarters.garth.car.voice.PlaybackGaps
import com.headquarters.garth.car.voice.ReplyAudio
import com.headquarters.garth.car.voice.ReplyPlayer
import com.headquarters.garth.car.voice.Scheduler
import com.headquarters.garth.car.voice.StreamedReply
import com.headquarters.garth.car.voice.TurnError
import com.headquarters.garth.car.voice.Utterances
import com.headquarters.garth.car.voice.WriteOutcome
import com.headquarters.garth.car.voice.sayWhole
import com.headquarters.garth.car.voice.writeWithProgress
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

private const val TAG = "GarthCar"

/** Everything the panel plays, and the focus it asks for, is the same kind of audio, so it all takes one route to the car. */
private val SPEECH_ATTRIBUTES: AudioAttributes = AudioAttributes.Builder()
    .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
    .setUsage(AudioAttributes.USAGE_ASSISTANT)
    .build()

/** Speech lead-in lets the car's audio route open before the first spoken word. */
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
 * Transient focus, held only while the mic is open or G.A.R.T.H. is talking: see the README's "Audio focus". Recording asks
 * for exclusive focus, as the car microphone guide requires; speech asks for plain transient focus, which pauses the
 * operator's music rather than ducking it.
 */
class AndroidAudioFocus(context: Context) : AudioFocusGate {
    private val audioManager = context.getSystemService(AudioManager::class.java)
    private var request: AudioFocusRequest? = null
    private var borrowed: () -> Unit = {}
    private var returned: () -> Unit = {}

    override fun onBorrowed(borrowed: () -> Unit, returned: () -> Unit) {
        this.borrowed = borrowed
        this.returned = returned
    }

    override fun acquire(onLost: () -> Unit): Boolean = acquire(FocusUse.SPEECH, onLost)

    override fun acquire(use: FocusUse, onLost: () -> Unit): Boolean {
        release() // one left over from a loss, which Android has already let go of; abandoning it again is harmless
        return ask(use, onLost)
    }

    /** The new request first, so the music never gets a moment back, then the old one goes. Its callbacks are already ignored. */
    override fun switchTo(use: FocusUse, onLost: () -> Unit): Boolean {
        val old = request
        request = null
        val granted = ask(use, onLost)
        old?.let { audioManager?.abandonAudioFocusRequest(it) }
        return granted
    }

    private fun ask(use: FocusUse, onLost: () -> Unit): Boolean {
        val gain = when (use) {
            FocusUse.RECORDING -> AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_EXCLUSIVE
            FocusUse.SPEECH -> AudioManager.AUDIOFOCUS_GAIN_TRANSIENT
        }
        lateinit var newRequest: AudioFocusRequest
        newRequest = AudioFocusRequest.Builder(gain)
            .setAudioAttributes(SPEECH_ATTRIBUTES)
            .setOnAudioFocusChangeListener { change ->
                val current = request === newRequest
                CarTrace.line("focus change $change${if (current) "" else " for a request already let go, ignored"}")
                // one let go of, between sentences say, must never be read as the focus being taken
                if (!current) return@setOnAudioFocusChangeListener
                when (change) {
                    AudioManager.AUDIOFOCUS_LOSS -> onLost()
                    AudioManager.AUDIOFOCUS_LOSS_TRANSIENT -> borrowed()
                    AudioManager.AUDIOFOCUS_GAIN -> returned()
                }
            }
            .build()
        val granted = audioManager?.requestAudioFocus(newRequest) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED
        Log.i(TAG, "focus for $use ${if (granted) "granted" else "refused"} at ${SystemClock.elapsedRealtime()}")
        request = if (granted) newRequest else null
        return granted
    }

    override fun release() {
        request?.let { audioManager?.abandonAudioFocusRequest(it) }
        request = null
    }
}

/**
 * The phone's own text-to-speech. It needs nothing from Headquarters, so it can say that Headquarters can't be reached. It's
 * also the fallback for a sentence Kokoro couldn't make. Its voice isn't G.A.R.T.H.'s, and if the phone has no voice data, it
 * stays silent and the amber orb is all there is.
 */
class DeviceVoice(context: Context) : ErrorVoice {
    private val main = Handler(Looper.getMainLooper())
    private var ready = false

    /** Who the error words belong to, so the controller's stop can't touch a reply's words. */
    private object Errors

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

    private val utterances = Utterances(stopEngine = { if (ready) engine.stop() })

    private fun finish(id: String) {
        main.post { utterances.finish(id) }
    }

    override fun say(error: TurnError, onDone: () -> Unit) = speak(error.spoken.orEmpty(), Errors, true, onDone)

    /**
     * Call on the main thread. [onDone] runs there, within a bound however the engine behaves, unless [owner]'s words are
     * stopped first. If [current] is false, the turn they were for has gone, and nothing is said.
     */
    private fun speak(text: String, owner: Any, current: Boolean, onDone: () -> Unit) {
        if (!current) return
        if (!ready || text.isBlank()) {
            main.post { onDone() }
            return
        }
        val id = utterances.begin(owner, current, onDone) ?: return
        if (engine.speak(text, TextToSpeech.QUEUE_FLUSH, null, id) != TextToSpeech.SUCCESS) {
            finish(id)
            return
        }
        // an engine that never reports back mustn't hold the operator's music paused, nor go on talking once the focus goes
        main.postDelayed({ utterances.expire(id) }, 2_000L + text.length * 120L)
    }

    /**
     * From a background thread: blocks until [owner]'s words are said, true, or [interrupted] says to stop, false. Then only
     * [owner]'s words are stopped, so nothing is said while the focus is lent or after the reply is stopped, and nobody
     * else's words are cut off. Words whose turn has gone by the time the main thread gets to them are never started.
     */
    fun speakInterruptibly(text: String, owner: Any, interrupted: () -> Boolean): Boolean {
        val done = CountDownLatch(1)
        main.post { speak(text, owner, current = !interrupted()) { done.countDown() } }
        val limit = 2_000L + text.length * 150L
        var waited = 0L
        while (true) {
            if (interrupted()) {
                main.post { utterances.stop(owner) }
                return false
            }
            if (done.await(20, TimeUnit.MILLISECONDS)) return true
            waited += 20
            if (waited >= limit) return true
        }
    }

    /** The error words only. */
    override fun stop() = utterances.stop(Errors)

    /** [owner]'s words only, on the main thread. */
    fun stop(owner: Any) = utterances.stop(owner)

    fun close() {
        utterances.stopAll()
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
        @Volatile var paused = false

        /** Starts [track] unless it's held, in which case [resume] starts it. Locked so that a pause can't land just before the start. */
        @Synchronized fun start(track: AudioTrack) {
            if (!paused) track.play()
        }

        @Synchronized fun pause() {
            paused = true
            onTrack { it.pause() }
        }

        @Synchronized fun resume() {
            paused = false
            onTrack { it.play() }
        }

        /** Takes the track away, silenced and emptied, so a resume can't start what it held. The caller releases it. */
        @Synchronized fun drop(): AudioTrack? {
            val old = track ?: return null
            track = null
            try {
                old.pause()
                old.flush()
            } catch (e: IllegalStateException) {
                Log.d(TAG, "The track had already gone")
            }
            return old
        }

        /** The player's thread may have just released it, and that mustn't take the main thread down. */
        private fun onTrack(action: (AudioTrack) -> Unit) {
            try {
                track?.let(action)
            } catch (e: IllegalStateException) {
                Log.d(TAG, "The track had already gone")
            }
        }

        fun waitWhilePaused() {
            while (paused && !stopped) Thread.sleep(20)
        }
    }

    private var current: Playback? = null
    private var gaps: PlaybackGaps? = null

    override fun onGaps(gaps: PlaybackGaps) {
        this.gaps = gaps
    }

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
        var refocused = false // the focus was let go in the gap just ended, and asked for again
        while (!playback.stopped) {
            playback.waitWhilePaused() // so the time held back doesn't count as silence from Headquarters
            // a sentence that comes while the last is still being heard, or held by the camera, leaves no gap at all
            val heardTo = written
            val next: StreamedReply.Next = stream.nextOrGap(
                paused = { playback.paused },
                unheardFrames = { unheardFrames(playback, heardTo) },
                stopped = { playback.stopped },
                dropStuck = {
                    // what it still holds mustn't play later, over the music, once the focus has gone
                    Log.w(TAG, "The track stopped playing with audio still queued; dropping it")
                    playback.drop()?.let { release(it) }
                },
            ) ?: run {
                if (playback.stopped) return null
                // all heard and nothing more yet: G.A.R.T.H. may be running something, so the focus may go meanwhile
                main.post { if (!playback.stopped) gaps?.silent() }
                val later = stream.nextAfterGap(BETWEEN_SENTENCES_MILLIS, paused = { playback.paused }, stopped = { playback.stopped }) ?: return null
                if (later is StreamedReply.Next.Play) {
                    // only if the focus went in the gap and came back: within the grace period the music never resumed
                    refocused = awaitFocus(playback) ?: return null
                }
                later
            }
            when (next) {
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
                        refocused = false // the phone's voice has no lead-in to give, and the next clip gets a new track's
                        // the phone's voice can't pause, so a lend stops it, and it's said again once the focus is back.
                        // Its words are this playback's, so a stop of this reply can't cut off anyone else's.
                        sayWhole(
                            part.text,
                            paused = { playback.paused },
                            stopped = { playback.stopped },
                            waitWhilePaused = playback::waitWhilePaused,
                            speak = { text, interrupted -> fallback.speakInterruptibly(text, playback, interrupted) },
                        )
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
                            playback.start(track)
                            val silence = ShortArray(LEAD_IN_MILLIS * rate * channels / 1000)
                            if (!writeAll(track, silence, playback)) return if (playback.stopped) null else TurnError.GENERIC
                            written += silence.size / channels
                        } else if (refocused) {
                            // the music came back in the gap: a moment for it to pause before the first word
                            val silence = ShortArray(LEAD_IN_MILLIS * rate * channels / 1000)
                            if (!writeAll(playback.track ?: return null, silence, playback)) return if (playback.stopped) null else TurnError.GENERIC
                            written += silence.size / channels
                        }
                        refocused = false
                        val track = playback.track ?: return null
                        if (!writeAll(track, clip.samples, playback)) return if (playback.stopped) null else TurnError.GENERIC
                        written += clip.samples.size / channels
                    }
                }
            }
        }
        return null
    }

    /** Frames written but not yet played, by the track's own head, so a gap is only a gap once it's all out. */
    private fun unheardFrames(playback: Playback, frames: Long): Long {
        val track = playback.track ?: return 0
        return try {
            (frames - (track.playbackHeadPosition.toLong() and 0xffffffffL)).coerceAtLeast(0)
        } catch (e: IllegalStateException) {
            0
        }
    }

    /**
     * More is ready after a gap: waits until the controller holds the focus again. Whether it had been let go and asked for
     * again, false within the grace period, or null if the reply was stopped first.
     */
    private fun awaitFocus(playback: Playback): Boolean? {
        val ready = CountDownLatch(1)
        var refocused = false // written before the count down, which publishes it to this thread
        main.post {
            if (playback.stopped) return@post
            val listener = gaps
            if (listener == null) {
                ready.countDown()
            } else {
                listener.sounding { again ->
                    refocused = again
                    ready.countDown()
                }
            }
        }
        while (!playback.stopped) {
            if (ready.await(50, TimeUnit.MILLISECONDS)) return refocused
        }
        return null
    }

    /** Without blocking in the write, so that stop() takes effect at once: a paused track would hold a blocking write for good. */
    private fun writeAll(track: AudioTrack, samples: ShortArray, playback: Playback): Boolean {
        val outcome = writeWithProgress(
            samples.size,
            write = { from -> track.write(samples, from, samples.size - from, AudioTrack.WRITE_NON_BLOCKING) },
            paused = { playback.paused },
            stopped = { playback.stopped },
        )
        when (outcome) {
            WriteOutcome.STALLED -> {
                // taking nothing and not held for the camera: the clip fails, and the focus goes with the reply
                Log.w(TAG, "The audio track took nothing for 3 s; dropping it")
                CarTrace.line("reply audio stalled; the clip failed")
                playback.drop()?.let { release(it) }
            }
            WriteOutcome.REFUSED -> Log.w(TAG, "The audio track refused its samples")
            WriteOutcome.WRITTEN, WriteOutcome.STOPPED -> Unit
        }
        return outcome == WriteOutcome.WRITTEN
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
            var held = 0L // a held track's head doesn't move, and that's no reason to give up on it
            while (!playback.stopped && track.playbackHeadPosition.toLong() and 0xffffffffL < frames && SystemClock.elapsedRealtime() - started - held < limit) {
                Thread.sleep(20)
                if (playback.paused) held += 20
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

    override fun pause() {
        current?.pause()
    }

    override fun resume() {
        current?.resume()
    }

    override fun stop() {
        val playback = current ?: return
        current = null
        playback.stopped = true
        fallback.stop(playback) // this reply's words only; any still queued for it are dropped when they come up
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
        const val BETWEEN_SENTENCES_MILLIS = 90_000L // G.A.R.T.H. may be working between sentences, with the music back, but not for ever
    }
}
