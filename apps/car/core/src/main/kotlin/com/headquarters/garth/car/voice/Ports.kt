package com.headquarters.garth.car.voice

fun interface Cancellable {
    fun cancel()
}

/** Runs a task later on the controller's thread (the main thread on Android). */
fun interface Scheduler {
    fun schedule(delayMillis: Long, task: () -> Unit): Cancellable
}

/** Holds audio focus for a turn, which pauses the operator's music. */
interface AudioFocusGate {
    /** Returns false if focus was refused. [onLost] fires if focus is taken away later. */
    fun acquire(onLost: () -> Unit): Boolean
    fun release()
}

interface ToneCues {
    fun listeningStarted()
    fun listeningStopped()
}

/** Receives what the microphone hears. */
interface CaptureSink {
    /** May arrive on a background thread. [pcm] is only valid during the call. */
    fun onAudio(pcm: ByteArray, length: Int)

    /** The speaker finished or dismissed the mic. Called on the controller's thread. */
    fun onSpeechEnded()

    /** Called on the controller's thread. */
    fun onFailed()
}

/**
 * Where real recording goes. `CarMicVoiceCapture` in the app module implements this with
 * CarAudioRecord. Audio focus is already held by the time [start] is called.
 */
interface VoiceCapture {
    fun start(sink: CaptureSink)
    fun stop()
}

/** Reply audio, in whatever form the real backend ends up delivering it. */
interface ReplyAudio

/** All calls arrive on the controller's thread, except that [TurnBackend.audio] may not. */
interface TurnListener {
    fun onTranscript()
    fun onReply(reply: ReplyAudio)
    fun onFailed()
}

/** Where the real speech-to-reply service goes. Phase 1 only has a fake and calls nothing. */
interface TurnBackend {
    fun begin(listener: TurnListener)
    fun audio(pcm: ByteArray, length: Int)
    fun audioEnded()
    fun cancel()
}

/** Where real reply playback goes. */
interface ReplyPlayer {
    fun play(reply: ReplyAudio, onFinished: () -> Unit, onFailed: () -> Unit)
    fun stop()
}
