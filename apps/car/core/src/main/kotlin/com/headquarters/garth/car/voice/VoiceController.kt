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
    private val errorVoice: ErrorVoice = SilentErrorVoice,
    /** What stops a turn before it starts, if anything: not paired, no microphone permission. */
    private val preflight: () -> TurnError? = { null },
) {
    var state: VoiceState = VoiceState.IDLE
        private set

    var onStateChanged: (VoiceState) -> Unit = {}

    @Volatile // read on the microphone's thread
    private var turn = 0
    private var focusHeld = false
    private var errorTimer: Cancellable? = null
    private var captureTimer: Cancellable? = null
    private var errorSpeaking = false
    private var errorHoldOver = false

    /** Whether the last reply reached its end. If not, a "yes" may not cover a read-back that was cut short. */
    private var replyHeard = true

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
        preflight()?.let {
            fail(it)
            return
        }
        if (!holdFocus()) {
            fail(TurnError.FOCUS_REFUSED)
            return
        }
        move(VoiceEvent.TALK_TAPPED)
        cues.listeningStarted()
        val thisTurn = turn
        backend.begin(turnListener(thisTurn), cutOff = !replyHeard)
        val sink = captureSink(thisTurn)
        if (cues.startCueMillis <= 0) {
            capture.start(sink)
        } else {
            captureTimer = scheduler.schedule(cues.startCueMillis) {
                captureTimer = null
                ifCurrent(thisTurn) { capture.start(sink) }
            }
        }
    }

    private fun endListening(event: VoiceEvent) {
        stopCapture()
        cues.listeningStopped()
        backend.audioEnded()
        move(event)
    }

    private fun stopCapture() {
        captureTimer?.cancel()
        captureTimer = null
        capture.stop()
    }

    private fun fail(error: TurnError) {
        abandonTurn()
        move(VoiceEvent.FAILED)
        val thisTurn = turn
        errorHoldOver = false
        errorTimer = scheduler.schedule(errorHoldMillis) {
            errorTimer = null
            errorHoldOver = true
            if (!errorSpeaking) move(VoiceEvent.ERROR_SHOWN)
        }
        if (error.spoken == null) {
            releaseFocus()
            return
        }
        // said over the music, or with focus already held from the turn: either way it's let go once it's been said
        holdFocus()
        errorSpeaking = true
        errorVoice.say(error) {
            ifCurrent(thisTurn) {
                errorSpeaking = false
                releaseFocus()
                if (errorHoldOver) move(VoiceEvent.ERROR_SHOWN)
            }
        }
    }

    /** Stops whatever the current state has running and disowns its pending callbacks. */
    private fun abandonTurn() {
        turn++
        errorTimer?.cancel()
        errorTimer = null
        errorSpeaking = false
        errorVoice.stop()
        when (state) {
            VoiceState.LISTENING -> {
                stopCapture()
                cues.listeningStopped()
                backend.cancel()
            }
            VoiceState.TRANSCRIBING, VoiceState.THINKING -> backend.cancel()
            VoiceState.SPEAKING -> {
                player.stop()
                backend.cancel() // more of the reply may still be on its way
            }
            VoiceState.IDLE, VoiceState.ERROR -> Unit
        }
    }

    private fun holdFocus(): Boolean {
        if (focusHeld) return true
        focusHeld = focus.acquire(onLost = {
            focusHeld = false
            when (state) {
                // Without focus we must stop recording; the operator's music or a call has taken over.
                VoiceState.LISTENING, VoiceState.TRANSCRIBING -> fail(TurnError.FOCUS_LOST)
                // Not a fault: music the operator asked for starts during the reply, and that's what they wanted.
                VoiceState.THINKING, VoiceState.SPEAKING -> {
                    abandonTurn()
                    move(VoiceEvent.RESET)
                }
                VoiceState.ERROR, VoiceState.IDLE -> errorVoice.stop()
            }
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
        // the reader of an abandoned turn must not feed the next one
        override fun onAudio(pcm: ByteArray, length: Int) = ifCurrent(thisTurn) { backend.audio(pcm, length) }

        override fun onSpeechEnded() = ifCurrent(thisTurn) {
            if (state == VoiceState.LISTENING) endListening(VoiceEvent.SPEECH_ENDED)
        }

        override fun onFailed(error: TurnError) = ifCurrent(thisTurn) { fail(error) }
    }

    private fun turnListener(thisTurn: Int) = object : TurnListener {
        override fun onTranscript() = ifCurrent(thisTurn) {
            replyHeard = false // from here a reply is owed, and it's unheard until it finishes
            move(VoiceEvent.TRANSCRIPT_READY)
        }

        override fun onReply(reply: ReplyAudio) = ifCurrent(thisTurn) {
            move(VoiceEvent.REPLY_READY)
            player.play(
                reply,
                onFinished = {
                    ifCurrent(thisTurn) {
                        replyHeard = true
                        releaseFocus()
                        move(VoiceEvent.REPLY_FINISHED)
                    }
                },
                onFailed = { error -> ifCurrent(thisTurn) { fail(error) } },
            )
        }

        override fun onFailed(error: TurnError) = ifCurrent(thisTurn) { fail(error) }
    }
}
