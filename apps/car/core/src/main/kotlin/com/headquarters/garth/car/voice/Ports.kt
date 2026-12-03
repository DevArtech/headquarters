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

/** What the focus is for, which decides the kind Android is asked for. See the README's "Audio focus". */
enum class FocusUse {
    /** The mic is open: exclusive, so nothing else, not even a notification sound, plays into it. */
    RECORDING,

    /** G.A.R.T.H. is talking: transient, so the operator's music pauses and comes back after. */
    SPEECH,
}

/**
 * Holds audio focus while the mic is open or G.A.R.T.H.'s voice is playing, which pauses the operator's music. It's let go
 * while the reply is being worked on and in a long gap between sentences, so the music comes back then.
 */
interface AudioFocusGate {
    /** Returns false if focus was refused. [onLost] fires if focus is taken away later. */
    fun acquire(onLost: () -> Unit): Boolean

    /** As [acquire], asking for the kind of focus [use] wants. Never called while focus is held. */
    fun acquire(use: FocusUse, onLost: () -> Unit): Boolean = acquire(onLost)

    /**
     * Swaps the focus held for the kind [use] wants, as when the mic opens straight after G.A.R.T.H. speaks. A real gate asks
     * for the new one before letting the old go, so the music can't come back in between. False, holding nothing, if refused.
     * Nothing the old request says afterwards may reach its callbacks.
     */
    fun switchTo(use: FocusUse, onLost: () -> Unit): Boolean {
        release()
        return acquire(use, onLost)
    }

    fun release()

    /** Who to tell when something borrows the focus for a while, as opposed to taking it, and when it comes back. Called once. */
    fun onBorrowed(borrowed: () -> Unit, returned: () -> Unit) = Unit
}

interface ToneCues {
    /** How long after [listeningStarted] the microphone should open, so it doesn't hear the cue. */
    val startCueMillis: Long get() = 0

    /** How long the cue [listeningStopped] plays lasts, so the focus is kept until it has been heard. */
    val stopCueMillis: Long get() = 0

    fun listeningStarted()
    fun listeningStopped()
}

/** The car panel uses visual listening feedback, without beeps or a cue delay. */
object SilentToneCues : ToneCues {
    override fun listeningStarted() = Unit
    override fun listeningStopped() = Unit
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

    /** Whether the panel is off the car's screen. It matters to how a mic that's gone dead is read: see [EndOfSpeechDetector.holdDropouts]. */
    fun panelHidden(hidden: Boolean) = Unit
}

/** Reply audio, in whatever form the backend delivers it. */
interface ReplyAudio {
    /** Whether the words end on a question, read once it has finished: the mic then opens for the answer. */
    val endsOnQuestion: Boolean get() = false
}

/** Words that end on a question, allowing for a closing quote or bracket. */
fun endsOnQuestion(text: String): Boolean = Regex("""\?["'\u201D\u2019)\]]*\s*$""").containsMatchIn(text)

/** All calls arrive on the controller's thread, except that [TurnBackend.audio] may not. */
interface TurnListener {
    fun onTranscript()
    fun onReply(reply: ReplyAudio)

    /** The turn ended with nothing said on purpose (a song change): no reply, no error, nothing to hear. */
    fun onQuiet()
    fun onFailed(error: TurnError = TurnError.GENERIC)
}

/** Speech in, a reply out. */
interface TurnBackend {
    /** [cutOff]: the operator may not have heard all of the reply before this one. */
    fun begin(listener: TurnListener, cutOff: Boolean)

    /** A turn from words, not speech: a button on a panel. The listener hears [TurnListener.onTranscript] at once. */
    fun typed(listener: TurnListener, cutOff: Boolean, words: String) {
        begin(listener, cutOff)
        audioEnded()
    }

    fun audio(pcm: ByteArray, length: Int)
    fun audioEnded()
    fun cancel()
}

/** Plays a reply. Callbacks arrive on the controller's thread, and not at all after [stop]. */
interface ReplyPlayer {
    fun play(reply: ReplyAudio, onFinished: () -> Unit, onFailed: (TurnError) -> Unit)
    fun stop()

    /** Holds what's playing, or what's about to, where it is until [resume]. */
    fun pause() = Unit
    fun resume() = Unit

    /** Who to tell about gaps in what's playing, so the focus can be let go in a long one. Called once. */
    fun onGaps(gaps: PlaybackGaps) = Unit
}

/**
 * Gaps in a reply: G.A.R.T.H. may be running something between two sentences. Calls arrive on the controller's thread, and
 * only for what's playing now. A player that never calls these keeps the focus to the end, as before.
 */
interface PlaybackGaps {
    /** Everything so far has been heard, and nothing more is ready yet. */
    fun silent()

    /**
     * More is ready after [silent]. Nothing plays until [go], which comes once the focus is held again. refocused is true only
     * if the focus had been let go in the gap and was asked for again, when the music may still be fading out under the first
     * word; within the grace period it never left, and it's false.
     */
    fun sounding(go: (refocused: Boolean) -> Unit)
}
