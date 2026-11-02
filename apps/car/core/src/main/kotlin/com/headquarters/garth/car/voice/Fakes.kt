package com.headquarters.garth.car.voice

/** Phase 1 stand-in for the microphone: "hears" speech for a while, then says it ended. */
class FakeVoiceCapture(
    private val scheduler: Scheduler,
    private val listenMillis: Long = 3_000,
) : VoiceCapture {
    private var timer: Cancellable? = null

    override fun start(sink: CaptureSink) {
        timer = scheduler.schedule(listenMillis) { sink.onSpeechEnded() }
    }

    override fun stop() {
        timer?.cancel()
        timer = null
    }
}

/**
 * Phase 1 stand-in for the speech-to-reply service. It calls nothing. Every [failEveryNthTurn]th
 * turn fails while thinking, so the error orb can be seen on the bench; pass 0 to never fail.
 */
class FakeTurnBackend(
    private val scheduler: Scheduler,
    private val transcribeMillis: Long = 1_200,
    private val thinkMillis: Long = 2_000,
    private val failEveryNthTurn: Int = 4,
) : TurnBackend {
    private var listener: TurnListener? = null
    private var timer: Cancellable? = null
    private var turns = 0

    override fun begin(listener: TurnListener, cutOff: Boolean) {
        this.listener = listener
        turns++
    }

    override fun audio(pcm: ByteArray, length: Int) = Unit

    override fun audioEnded() {
        val current = listener ?: return
        val fails = failEveryNthTurn > 0 && turns % failEveryNthTurn == 0
        timer = scheduler.schedule(transcribeMillis) {
            current.onTranscript()
            timer = scheduler.schedule(thinkMillis) {
                if (fails) current.onFailed() else current.onReply(FakeReply)
            }
        }
    }

    override fun cancel() {
        timer?.cancel()
        timer = null
        listener = null
    }
}

/** The fake reply carries no audio; [FakeReplyPlayer] just waits as long as speech would take. */
object FakeReply : ReplyAudio

class FakeReplyPlayer(
    private val scheduler: Scheduler,
    private val speakMillis: Long = 3_000,
) : ReplyPlayer {
    private var timer: Cancellable? = null

    override fun play(reply: ReplyAudio, onFinished: () -> Unit, onFailed: (TurnError) -> Unit) {
        timer = scheduler.schedule(speakMillis) { onFinished() }
    }

    override fun stop() {
        timer?.cancel()
        timer = null
    }
}
