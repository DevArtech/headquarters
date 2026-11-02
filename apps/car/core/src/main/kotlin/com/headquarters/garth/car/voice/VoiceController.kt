package com.headquarters.garth.car.voice

/**
 * Runs one voice turn at a time: moves the state machine and drives focus, tones, capture, the
 * backend and playback. Call it on one thread only (the main thread on Android).
 *
 * Every turn has a number, and a callback from an abandoned turn is ignored, so a late reply can't
 * disturb the turn that replaced it.
 */
class VoiceController(
    private val capture: VoiceCapture,
    private val backend: TurnBackend,
    private val player: ReplyPlayer,
    private val cues: ToneCues,
    private val focus: AudioFocusGate,
    private val scheduler: Scheduler,
    private val errorHoldMillis: Long = 4_000,
) {
    var state: VoiceState = VoiceState.IDLE
        private set

    var onStateChanged: (VoiceState) -> Unit = {}

    private var turn = 0
    private var focusHeld = false
    private var errorTimer: Cancellable? = null

    /** The one button. */
    fun talk() {
        if (state == VoiceState.LISTENING) endListening(VoiceEvent.TALK_TAPPED) else startListening()
    }

    /** Stops everything and returns to idle, for when the panel leaves the car screen. */
    fun reset() {
        abandonTurn()
        releaseFocus()
        move(VoiceEvent.RESET)
    }

    private fun startListening() {
        abandonTurn()
        if (!holdFocus()) {
            fail()
            return
        }
        move(VoiceEvent.TALK_TAPPED)
        cues.listeningStarted()
        val thisTurn = turn
        backend.begin(turnListener(thisTurn))
        capture.start(captureSink(thisTurn))
    }

    private fun endListening(event: VoiceEvent) {
        capture.stop()
        cues.listeningStopped()
        backend.audioEnded()
        move(event)
    }

    private fun fail() {
        abandonTurn()
        releaseFocus()
        move(VoiceEvent.FAILED)
        errorTimer = scheduler.schedule(errorHoldMillis) {
            errorTimer = null
            move(VoiceEvent.ERROR_SHOWN)
        }
    }

    /** Stops whatever the current state has running and disowns its pending callbacks. */
    private fun abandonTurn() {
        turn++
        errorTimer?.cancel()
        errorTimer = null
        when (state) {
            VoiceState.LISTENING -> {
                capture.stop()
                cues.listeningStopped()
                backend.cancel()
            }
            VoiceState.TRANSCRIBING, VoiceState.THINKING -> backend.cancel()
            VoiceState.SPEAKING -> player.stop()
            VoiceState.IDLE, VoiceState.ERROR -> Unit
        }
    }

    private fun holdFocus(): Boolean {
        if (focusHeld) return true
        focusHeld = focus.acquire(onLost = {
            focusHeld = false
            // Without focus we must stop recording; the operator's music or a call has taken over.
            if (state != VoiceState.IDLE && state != VoiceState.ERROR) fail()
        })
        return focusHeld
    }

    private fun releaseFocus() {
        if (focusHeld) focus.release()
        focusHeld = false
    }

    private fun move(event: VoiceEvent) {
        val next = state.next(event)
        if (next == state) return
        state = next
        onStateChanged(next)
    }

    private inline fun ifCurrent(thisTurn: Int, block: () -> Unit) {
        if (thisTurn == turn) block()
    }

    private fun captureSink(thisTurn: Int) = object : CaptureSink {
        override fun onAudio(pcm: ByteArray, length: Int) = backend.audio(pcm, length)

        override fun onSpeechEnded() = ifCurrent(thisTurn) {
            if (state == VoiceState.LISTENING) endListening(VoiceEvent.SPEECH_ENDED)
        }

        override fun onFailed() = ifCurrent(thisTurn) { fail() }
    }

    private fun turnListener(thisTurn: Int) = object : TurnListener {
        override fun onTranscript() = ifCurrent(thisTurn) { move(VoiceEvent.TRANSCRIPT_READY) }

        override fun onReply(reply: ReplyAudio) = ifCurrent(thisTurn) {
            move(VoiceEvent.REPLY_READY)
            player.play(
                reply,
                onFinished = {
                    ifCurrent(thisTurn) {
                        releaseFocus()
                        move(VoiceEvent.REPLY_FINISHED)
                    }
                },
                onFailed = { ifCurrent(thisTurn) { fail() } },
            )
        }

        override fun onFailed() = ifCurrent(thisTurn) { fail() }
    }
}
