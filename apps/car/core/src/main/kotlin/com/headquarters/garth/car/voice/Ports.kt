package com.headquarters.garth.car.voice

fun interface Cancellable {
    fun cancel()
}

/** Runs a task later on the controller's thread (the main thread on Android). */
fun interface Scheduler {
    fun schedule(delayMillis: Long, task: () -> Unit): Cancellable
}

/**
 * Why a turn failed, and what G.A.R.T.H. says about it. Nothing is on screen to read, so the amber orb and these words are
 * all the operator gets. Null means say nothing: the car's audio belongs to something else, such as a phone call.
 */
enum class TurnError(val spoken: String?) {
    NOT_PAIRED("This phone isn't paired with Headquarters. When you're parked, open G.A.R.T.H. on your phone to pair it."),
    NO_MIC_PERMISSION("I don't have the microphone. When you're parked, open G.A.R.T.H. on your phone and allow it."),
    HQ_UNREACHABLE("I can't reach Headquarters. Tailscale may be off on your phone."),
    NO_SPEECH("I didn't hear anything."),
    HQ_FAILED("Headquarters couldn't manage that. Please try again."),
    ANSWER_LOST("I lost that one. Please say it again."),
    NO_ANSWER("I didn't get an answer for you. Please try again."),
    TOO_SLOW("That's taking a while. It may still be running at Headquarters."),
    MIC_FAILED("The car's microphone isn't working."),
    GENERIC("Something went wrong."),
    FOCUS_REFUSED(null),
    FOCUS_LOST(null),
}

/** Holds audio focus for a turn, which pauses the operator's music. */
interface AudioFocusGate {
    /** Returns false if focus was refused. [onLost] fires if focus is taken away later. */
    fun acquire(onLost: () -> Unit): Boolean
    fun release()
}

interface ToneCues {
    /** How long after [listeningStarted] the microphone should open, so it doesn't hear the cue. */
    val startCueMillis: Long get() = 0

    fun listeningStarted()
    fun listeningStopped()
}

/** Says a [TurnError] without Headquarters, which may be the very thing that's unreachable. */
interface ErrorVoice {
    /** [onDone] runs on the controller's thread, unless [stop] came first. */
    fun say(error: TurnError, onDone: () -> Unit)
    fun stop()
}

object SilentErrorVoice : ErrorVoice {
    override fun say(error: TurnError, onDone: () -> Unit) = onDone()
    override fun stop() = Unit
}

/** Receives what the microphone hears. */
interface CaptureSink {
    /** May arrive on a background thread. [pcm] is only valid during the call. */
    fun onAudio(pcm: ByteArray, length: Int)

    /** The speaker finished or dismissed the mic. Called on the controller's thread. */
    fun onSpeechEnded()

    /** Called on the controller's thread. */
    fun onFailed(error: TurnError = TurnError.MIC_FAILED)
}

/** Recording, 16 kHz 16-bit little-endian PCM. Audio focus is already held by the time [start] is called. */
interface VoiceCapture {
    fun start(sink: CaptureSink)
    fun stop()
}

/** Reply audio, in whatever form the backend delivers it. */
interface ReplyAudio

/** All calls arrive on the controller's thread, except that [TurnBackend.audio] may not. */
interface TurnListener {
    fun onTranscript()
    fun onReply(reply: ReplyAudio)
    fun onFailed(error: TurnError = TurnError.GENERIC)
}

/** Speech in, a reply out. */
interface TurnBackend {
    /** [cutOff]: the operator may not have heard all of the reply before this one. */
    fun begin(listener: TurnListener, cutOff: Boolean)
    fun audio(pcm: ByteArray, length: Int)
    fun audioEnded()
    fun cancel()
}

/** Plays a reply. Callbacks arrive on the controller's thread, and not at all after [stop]. */
interface ReplyPlayer {
    fun play(reply: ReplyAudio, onFinished: () -> Unit, onFailed: (TurnError) -> Unit)
    fun stop()
}
