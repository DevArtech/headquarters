package com.headquarters.garth.car.voice

/**
 * Runs one voice turn at a time: moves the state machine and drives focus, tones, capture, the
 * backend and playback. Call it on one thread only (the main thread on Android).
 *
 * Every turn has a number, and a callback from an abandoned turn is ignored, so a late reply can't
 * disturb the turn that replaced it.
 *
 * Announcements wait in a queue and play only from idle, so they never talk over the operator or a reply, and never disturb a
 * turn. They show as speaking. Talk cuts one off as it does a reply, but that isn't a reply cut short, so it leaves the
 * "yes" rule alone. Leaving the screen doesn't stop one: saying things while the panel is behind another app is the point.
 *
 * Nor does leaving the screen stop a turn, or the operator's speech. The backup camera hides the panel with no warning, and
 * a question asked before reversing, or while reversing, still gets its answer. See [panelHidden].
 *
 * What G.A.R.T.H. says that ends on a question opens the mic for the answer, as on the web, holding the focus so the music
 * doesn't come back in between. Only while the panel shows, as nothing else on the car's screen says it's listening. If
 * nothing is said it closes without a word, and the music comes back.
 *
 * The focus, which pauses the operator's music, is held only while there's something to hear or say: while the mic is open,
 * and while G.A.R.T.H.'s voice plays. It's let go while the words are transcribed and the reply worked on, and in a gap
 * between sentences once nothing has been ready for [gapGraceMillis], so the music plays on while tools run. It's asked for
 * again just before the next sentence. Letting it go ourselves is never a loss: Android says nothing to a request that's been
 * abandoned, and a late word from one is ignored all the same.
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
    private val announcements: AnnouncementPort? = null,
    private val clock: () -> Long = System::currentTimeMillis,
    /** A moment after a turn ends before an announcement, so the operator can tap Talk to answer. */
    private val announceSettleMillis: Long = 1_500,
    private val announceRetryMillis: Long = 10_000,
    private val announceTries: Int = 3,
    /** How long a reply waits for focus that was only borrowed, before the operator's music gets it back for good. */
    private val borrowedLimitMillis: Long = 120_000,
    /** Between the last word and the mic opening, so it doesn't hear the end of its own reply. */
    private val followUpSettleMillis: Long = 300,
    /**
     * The longest a recording lasts by the wall clock, whatever the mic does. The detector's own limit counts samples, so a mic
     * that stops delivering would never reach it. This is longer, so the detector normally ends it first, and under what HQ accepts.
     */
    private val listenLimitMillis: Long = 115_000,
    /** With the panel hidden, how long a mic may deliver nothing before what it heard is sent. Noticed within twice this. */
    private val micStallMillis: Long = 5_000,
    /** Why a recording ended, or anything else the next car test will need to read. Never anything said. */
    private val trace: (String) -> Unit = {},
    /** How long a gap between sentences may last with the music kept paused. Shorter gaps would only stutter it. */
    private val gapGraceMillis: Long = 1_200,
    /** How often a reply refused the focus, by a call perhaps, asks again, up to [borrowedLimitMillis]. */
    private val focusRetryMillis: Long = 1_000,
) {
    var state: VoiceState = VoiceState.IDLE
        private set

    var onStateChanged: (VoiceState) -> Unit = {}

    @Volatile // read on the microphone's thread
    private var turn = 0
    private var focusHeld = false
    private var errorTimer: Cancellable? = null
    private var captureTimer: Cancellable? = null
    private var listenLimit: Cancellable? = null
    private var micWatch: Cancellable? = null

    @Volatile // written on the microphone's thread during a recording
    private var micChunks = 0
    private var errorSpeaking = false
    private var errorHoldOver = false

    /** Whether the last reply reached its end. If not, a "yes" may not cover a read-back that was cut short. */
    private var replyHeard = true

    private class Queued(val announcement: Announcement) {
        var audio: ReplyAudio? = null
        var failures = 0
    }

    private val waiting = ArrayDeque<Queued>()
    private var announcing: Queued? = null
    private var preparing = false
    private var pumpTimer: Cancellable? = null
    private var closed = false
    private var borrowed = false
    private var borrowedTimer: Cancellable? = null
    private var panelShowing = true
    private var followUpTimer: Cancellable? = null

    /** This listening opened by itself after a question, rather than for a tap, so hearing nothing isn't a fault. */
    private var followUpOpen = false

    /** Counts requests for the focus, so a word about one that's been let go can't be taken for news of the current one. */
    private var focusRequest = 0

    /** The kind of focus held, while [focusHeld]. */
    private var focusUse = FocusUse.SPEECH

    /** Lets the focus go a moment from now: in a gap between sentences, or once the stop cue has played. Any hold cancels it. */
    private var pendingRelease: Cancellable? = null
    private var focusRetry: Cancellable? = null

    /** The player has played all it had and waits for more. */
    private var playerSilent = false

    init {
        focus.onBorrowed(::focusBorrowed, ::focusReturned)
        player.onGaps(object : PlaybackGaps {
            override fun silent() {
                if (state != VoiceState.SPEAKING) return
                playerSilent = true
                startGap()
            }

            override fun sounding(go: (refocused: Boolean) -> Unit) {
                if (state != VoiceState.SPEAKING) return
                playerSilent = false
                val refocused = !focusHeld // held still, within the grace period, and the music never came back
                speakWithFocus("next sentence") { go(refocused) }
            }
        })
    }

    /** The one button. */
    fun talk() {
        if (state == VoiceState.LISTENING) endListening(VoiceEvent.TALK_TAPPED) else startListening()
    }

    /**
     * A button on one of G.A.R.T.H.'s panels: its words go as the operator's message, as a click does on the web, and the
     * reply is spoken as any other. Like Talk it cuts off whatever was happening, a reply or an announcement included.
     */
    fun sendWords(words: String) {
        if (closed || words.isBlank()) return
        abandonTurn()
        // no microphone is needed for a tap
        preflight()?.takeIf { it != TurnError.NO_MIC_PERMISSION }?.let {
            fail(it)
            return
        }
        releaseFocus("while a tapped button's turn is worked on") // there's nothing to hear until the reply
        trace("panel button tapped in $state")
        move(VoiceEvent.RESET)
        move(VoiceEvent.TALK_TAPPED)
        move(VoiceEvent.SPEECH_ENDED)
        backend.typed(turnListener(turn), cutOff = !replyHeard, words = words)
    }

    /**
     * The panel has left the car screen: the backup camera, or another app. The turn carries on and its reply is still spoken.
     * A recording carries on too, and ends the usual way, when the speech does. Talk can't be tapped from here, so the limits
     * are what stop a hidden mic staying open: [listenLimitMillis], and [micStallMillis] if Android stops feeding it.
     */
    fun panelHidden() {
        panelShowing = false
        capture.panelHidden(true)
        if (followUpTimer != null) {
            cancelFollowUp()
            releaseFocus("as the panel hid before the mic opened")
        }
        if (state == VoiceState.LISTENING && micWatch == null) watchMic()
    }

    fun panelShown() {
        panelShowing = true
        capture.panelHidden(false)
    }

    private fun watchMic() {
        val seen = micChunks
        micWatch = scheduler.schedule(micStallMillis) {
            micWatch = null
            if (micChunks != seen) {
                watchMic()
            } else {
                trace("mic delivered nothing for ${micStallMillis / 1000} s while hidden; sending what it heard")
                endListening(VoiceEvent.SPEECH_ENDED)
            }
        }
    }

    private fun cancelFollowUp() {
        followUpTimer?.cancel()
        followUpTimer = null
    }

    /** G.A.R.T.H. has finished speaking. */
    private fun spoke(endedOnQuestion: Boolean) {
        val answerWanted = endedOnQuestion && panelShowing && !closed
        if (!answerWanted) releaseFocus("after speaking")
        move(VoiceEvent.REPLY_FINISHED)
        if (!answerWanted) return
        followUpTimer = scheduler.schedule(followUpSettleMillis) {
            followUpTimer = null
            // an announcement may have got in first
            if (state == VoiceState.IDLE) {
                startListening()
                followUpOpen = state == VoiceState.LISTENING
            }
        }
    }

    /** Nobody answered a question they may not have wanted to: that's not worth saying "I didn't hear anything". */
    private fun failed(error: TurnError) {
        if (followUpOpen && error == TurnError.NO_SPEECH) {
            abandonTurn()
            releaseFocus("as the question went unanswered")
            move(VoiceEvent.RESET)
        } else {
            fail(error)
        }
    }

    /** Stops the turn and returns to idle. An announcement playing carries on. */
    fun reset() {
        if (announcing != null) return
        abandonTurn()
        releaseFocus("at reset")
        move(VoiceEvent.RESET)
    }

    /** Something to say when there's room. Call on the controller's thread. */
    fun announce(announcement: Announcement) {
        if (closed) return
        waiting.addLast(Queued(announcement))
        pump()
    }

    /** The session is over. What's unplayed isn't acknowledged, so Headquarters still has it for the next session, until it expires. */
    fun shutdown() {
        closed = true
        pumpTimer?.cancel()
        pumpTimer = null
        waiting.clear()
        if (announcing != null) {
            announcing = null
            player.stop()
        }
        abandonTurn()
        releaseFocus("at shutdown")
        move(VoiceEvent.RESET)
    }

    private fun pumpAfter(millis: Long) {
        pumpTimer?.cancel()
        pumpTimer = scheduler.schedule(millis) {
            pumpTimer = null
            pump()
        }
    }

    /** Starts the next announcement, if this is a moment for one. */
    private fun pump() {
        val port = announcements ?: return
        if (closed || state != VoiceState.IDLE || announcing != null) return
        while (waiting.firstOrNull()?.let { clock() >= it.announcement.expiresAt } == true) waiting.removeFirst() // better unsaid than stale
        val next = waiting.firstOrNull() ?: return
        val audio = next.audio
        if (audio == null) {
            if (preparing) return
            preparing = true
            port.prepare(next.announcement.text) { ready ->
                preparing = false
                if (ready == null) {
                    if (!closed) failed(next)
                } else {
                    next.audio = ready
                    pump()
                }
            }
            return
        }
        if (!holdFocus(FocusUse.SPEECH, "announcement")) {
            failed(next)
            return
        }
        waiting.removeFirst()
        next.audio = null // it can only be played once
        announcing = next
        val thisTurn = ++turn
        move(VoiceEvent.ANNOUNCEMENT_STARTED)
        player.play(
            audio,
            onFinished = {
                ifCurrent(thisTurn) {
                    announcing = null
                    port.report(next.announcement.id, AnnouncementOutcome.PLAYED)
                    spoke(endsOnQuestion(next.announcement.text))
                }
            },
            onFailed = {
                ifCurrent(thisTurn) {
                    announcing = null
                    releaseFocus("as an announcement failed")
                    waiting.addFirst(next)
                    move(VoiceEvent.REPLY_FINISHED)
                    failed(next)
                }
            },
        )
    }

    /** It couldn't be said just now: a call or directions may have the audio. Try again soon, and in the end put it on the car's screen. */
    private fun failed(item: Queued) {
        if (++item.failures < announceTries) {
            pumpAfter(announceRetryMillis)
            return
        }
        waiting.remove(item)
        val port = announcements ?: return
        if (port.showOnCar(item.announcement)) port.report(item.announcement.id, AnnouncementOutcome.NOTIFIED)
        if (waiting.isNotEmpty()) pumpAfter(announceSettleMillis)
    }

    private fun startListening() {
        abandonTurn()
        preflight()?.let {
            fail(it)
            return
        }
        if (!holdFocus(FocusUse.RECORDING, "recording")) {
            fail(TurnError.FOCUS_REFUSED)
            return
        }
        move(VoiceEvent.TALK_TAPPED)
        micChunks = 0
        listenLimit = scheduler.schedule(listenLimitMillis) {
            listenLimit = null
            trace("recording reached the ${listenLimitMillis / 1000} s limit; sending what it heard")
            endListening(VoiceEvent.SPEECH_ENDED)
        }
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
        // nothing to hear while it's transcribed and worked on, so the music comes back, once the stop cue has been heard
        if (cues.stopCueMillis <= 0) {
            releaseFocus("after recording")
        } else {
            releaseLater(cues.stopCueMillis, "after recording and its cue")
        }
    }

    private fun stopCapture() {
        captureTimer?.cancel()
        captureTimer = null
        listenLimit?.cancel()
        listenLimit = null
        micWatch?.cancel()
        micWatch = null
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
            releaseFocus("after $error")
            return
        }
        // Never said without the focus: refused, a call may have the audio, and the amber orb is all there is. Let go once said.
        if (!holdFocus(FocusUse.SPEECH, "error words")) {
            trace("error words for $error not said, as the focus was refused")
            return
        }
        errorSpeaking = true
        errorVoice.say(error) {
            ifCurrent(thisTurn) {
                errorSpeaking = false
                releaseFocus("after the error words")
                if (errorHoldOver) move(VoiceEvent.ERROR_SHOWN)
            }
        }
    }

    /** Stops whatever the current state has running and disowns its pending callbacks. */
    private fun abandonTurn() {
        turn++
        cancelFollowUp()
        followUpOpen = false
        focusRetry?.cancel()
        focusRetry = null
        playerSilent = false
        if (borrowed) {
            // what's still registered is a request that lost out, so whatever comes next must ask again
            endBorrowed()
            releaseFocus("as the turn waiting for it ended")
        }
        errorTimer?.cancel()
        errorTimer = null
        errorSpeaking = false
        errorVoice.stop()
        announcing?.let {
            // no turn is running during one, so there's nothing of a backend's to cancel
            announcing = null
            player.stop()
            announcements?.report(it.announcement.id, AnnouncementOutcome.INTERRUPTED)
            return
        }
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

    /** [phase] is for the trace: what the focus is wanted for. */
    private fun holdFocus(use: FocusUse, phase: String, quiet: Boolean = false): Boolean {
        pendingRelease?.cancel()
        pendingRelease = null
        // speech can use the recording's exclusive focus, but the mic must never open on speech's
        if (focusHeld && (use == focusUse || use == FocusUse.SPEECH)) {
            if (!quiet) trace("focus kept for $phase")
            return true
        }
        val switching = focusHeld
        val request = ++focusRequest
        val onLost = { if (request == focusRequest && focusHeld) focusLost() }
        focusHeld = if (switching) focus.switchTo(use, onLost) else focus.acquire(use, onLost)
        focusUse = use
        if (focusHeld || !quiet) {
            val verb = if (switching) "switched" else "requested"
            trace("focus $verb for $phase (${use.name.lowercase()}): ${if (focusHeld) "granted" else "refused"}")
        }
        return focusHeld
    }

    /**
     * G.A.R.T.H.'s voice is about to play: [play] once the focus is held. If it's refused, a call perhaps, the words wait
     * and it asks again, as a reply waits out the camera, up to [borrowedLimitMillis]. A reply owed isn't dropped lightly.
     */
    private fun speakWithFocus(phase: String, triesLeft: Long = borrowedLimitMillis / focusRetryMillis, play: () -> Unit) {
        if (holdFocus(FocusUse.SPEECH, phase, quiet = triesLeft < borrowedLimitMillis / focusRetryMillis)) {
            play()
            return
        }
        if (triesLeft <= 0) {
            trace("focus still refused for $phase after ${borrowedLimitMillis / 1000} s; the reply is dropped")
            abandonTurn()
            move(VoiceEvent.RESET)
            return
        }
        val thisTurn = turn
        focusRetry = scheduler.schedule(focusRetryMillis) {
            focusRetry = null
            ifCurrent(thisTurn) { speakWithFocus(phase, triesLeft - 1, play) }
        }
    }

    /** Nothing more to say yet. A short gap keeps the focus, as letting the music back for a moment would only stutter it. */
    private fun startGap() {
        if (!focusHeld || borrowed || pendingRelease != null) return
        releaseLater(gapGraceMillis, "in a gap between sentences")
    }

    private fun releaseLater(millis: Long, why: String) {
        pendingRelease?.cancel()
        pendingRelease = scheduler.schedule(millis) {
            pendingRelease = null
            releaseFocus(why)
        }
    }

    private fun focusLost() {
        focusHeld = false
        cancelFollowUp()
        announcing?.let {
            // not heard to the end, and the operator didn't ask it to stop: it goes back to the front
            turn++
            announcing = null
            player.stop()
            waiting.addFirst(it)
            move(VoiceEvent.RESET)
            failed(it)
            return
        }
        when (state) {
            // Taken for good: the operator's music or a call has taken over, so the recording stops. Only borrowing lets it go on.
            VoiceState.LISTENING, VoiceState.TRANSCRIBING -> fail(TurnError.FOCUS_LOST)
            // Not a fault: music the operator asked for starts during the reply, and that's what they wanted.
            VoiceState.THINKING, VoiceState.SPEAKING -> {
                abandonTurn()
                move(VoiceEvent.RESET)
            }
            // error words are short and stop for good; their callback won't come now, so the orb moves on by itself
            VoiceState.ERROR, VoiceState.IDLE -> {
                errorVoice.stop()
                if (errorSpeaking) {
                    errorSpeaking = false
                    if (errorHoldOver) move(VoiceEvent.ERROR_SHOWN)
                }
            }
        }
    }

    /**
     * Something has the audio for a while. A turn waits for it, with the reply held where it is. A recording carries on, as
     * lending out what comes out of the speakers doesn't stop the mic. If it does, the capture's own limits deal with that.
     */
    private fun focusBorrowed() {
        if (!focusHeld || borrowed) return
        if (state == VoiceState.IDLE || state == VoiceState.ERROR || announcing != null) {
            focus.release() // nothing will wait for this request, so it mustn't stay in Android's queue and come back later
            focusLost()
            return
        }
        if (!phaseHoldsFocus()) {
            // held only for the stop cue's tail: there's nothing to wait for, so it goes now rather than through thinking
            releaseFocus("as the audio was lent after recording")
            return
        }
        borrowed = true
        // a gap's release waits too: the focus must still be held when it comes back, or the reply would be held for good
        pendingRelease?.cancel()
        pendingRelease = null
        player.pause()
        borrowedTimer = scheduler.schedule(borrowedLimitMillis) {
            borrowedTimer = null
            abandonTurn()
            move(VoiceEvent.RESET)
        }
    }

    private fun focusReturned() {
        if (!borrowed) return
        endBorrowed()
        player.resume()
        settleFocus()
    }

    /** Whether this moment is one for the focus: the mic open, or G.A.R.T.H. speaking. Not transcribing or thinking. */
    private fun phaseHoldsFocus(): Boolean = when (state) {
        VoiceState.LISTENING, VoiceState.SPEAKING -> true
        VoiceState.TRANSCRIBING, VoiceState.THINKING -> false
        VoiceState.IDLE, VoiceState.ERROR -> errorSpeaking || followUpTimer != null
    }

    /** With the focus back, lets it go again if this moment shouldn't hold it, so nothing a lend cancelled can keep the music paused. */
    private fun settleFocus() {
        if (!focusHeld) return
        when {
            !phaseHoldsFocus() -> releaseFocus("as it came back after recording ended")
            playerSilent -> startGap()
        }
    }

    private fun endBorrowed() {
        borrowed = false
        borrowedTimer?.cancel()
        borrowedTimer = null
    }

    /** [why] is for the trace. */
    private fun releaseFocus(why: String) {
        endBorrowed()
        pendingRelease?.cancel()
        pendingRelease = null
        if (focusHeld) {
            focus.release()
            trace("focus released $why")
        }
        focusHeld = false
        focusRequest++ // whatever that request still has to say is about the past
    }

    private fun move(event: VoiceEvent) {
        val next = state.next(event)
        if (next == state) return
        state = next
        onStateChanged(next)
        if (next == VoiceState.IDLE && waiting.isNotEmpty()) pumpAfter(announceSettleMillis)
    }

    private inline fun ifCurrent(thisTurn: Int, block: () -> Unit) {
        if (thisTurn == turn) block()
    }

    private fun captureSink(thisTurn: Int) = object : CaptureSink {
        // the reader of an abandoned turn must not feed the next one
        override fun onAudio(pcm: ByteArray, length: Int) = ifCurrent(thisTurn) {
            if (length > 0) micChunks++ // only this thread writes it during a recording
            backend.audio(pcm, length)
        }

        override fun onSpeechEnded() = ifCurrent(thisTurn) {
            if (state == VoiceState.LISTENING) endListening(VoiceEvent.SPEECH_ENDED)
        }

        override fun onFailed(error: TurnError) = ifCurrent(thisTurn) {
            when {
                state != VoiceState.LISTENING -> Unit // a reader dying after its recording is over must not take the turn with it
                error != TurnError.NO_SPEECH && micChunks > 0 -> {
                    trace("mic failed with $error after hearing some; sending what it heard")
                    endListening(VoiceEvent.SPEECH_ENDED)
                }
                else -> failed(error)
            }
        }
    }

    private fun turnListener(thisTurn: Int) = object : TurnListener {
        override fun onTranscript() = ifCurrent(thisTurn) {
            followUpOpen = false
            replyHeard = false // from here a reply is owed, and it's unheard until it finishes
            move(VoiceEvent.TRANSCRIPT_READY)
        }

        override fun onReply(reply: ReplyAudio) = ifCurrent(thisTurn) {
            move(VoiceEvent.REPLY_READY)
            playerSilent = false
            speakWithFocus("reply") {
                player.play(
                    reply,
                    onFinished = {
                        ifCurrent(thisTurn) {
                            replyHeard = true
                            spoke(reply.endsOnQuestion)
                        }
                    },
                    onFailed = { error -> ifCurrent(thisTurn) { fail(error) } },
                )
                if (borrowed) player.pause() // it arrived while something else has the audio
            }
        }

        // silent on purpose: back to idle with no words, and the focus (if any) let go so the music plays on
        override fun onQuiet() = ifCurrent(thisTurn) {
            replyHeard = true // there was nothing to hear, so the next turn wasn't cut off
            releaseFocus("after a quiet turn")
            move(VoiceEvent.RESET)
        }

        override fun onFailed(error: TurnError) = ifCurrent(thisTurn) { failed(error) }
    }
}
