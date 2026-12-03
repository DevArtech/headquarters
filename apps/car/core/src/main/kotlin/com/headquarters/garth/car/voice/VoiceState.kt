package com.headquarters.garth.car.voice

/** The panel's six states. Each one has its own still orb image, because the car forbids animation. */
enum class VoiceState { IDLE, LISTENING, TRANSCRIBING, THINKING, SPEAKING, ERROR }

enum class VoiceEvent {
    TALK_TAPPED,
    SPEECH_ENDED,
    TRANSCRIPT_READY,
    REPLY_READY,
    ANNOUNCEMENT_STARTED,
    REPLY_FINISHED,
    FAILED,
    ERROR_SHOWN,
    RESET,
}

/**
 * The whole transition table. An event that doesn't apply leaves the state as it is.
 *
 * Talk always means the same thing: tapped while listening it ends the turn, tapped anywhere else
 * it starts listening, cutting off whatever G.A.R.T.H. was doing.
 */
fun VoiceState.next(event: VoiceEvent): VoiceState = when (event) {
    VoiceEvent.TALK_TAPPED -> if (this == VoiceState.LISTENING) VoiceState.TRANSCRIBING else VoiceState.LISTENING
    VoiceEvent.SPEECH_ENDED -> if (this == VoiceState.LISTENING) VoiceState.TRANSCRIBING else this
    VoiceEvent.TRANSCRIPT_READY -> if (this == VoiceState.TRANSCRIBING) VoiceState.THINKING else this
    VoiceEvent.REPLY_READY -> if (this == VoiceState.THINKING) VoiceState.SPEAKING else this
    VoiceEvent.ANNOUNCEMENT_STARTED -> if (this == VoiceState.IDLE) VoiceState.SPEAKING else this // only from rest: it never interrupts a turn
    VoiceEvent.REPLY_FINISHED -> if (this == VoiceState.SPEAKING) VoiceState.IDLE else this
    VoiceEvent.FAILED -> VoiceState.ERROR
    VoiceEvent.ERROR_SHOWN -> if (this == VoiceState.ERROR) VoiceState.IDLE else this
    VoiceEvent.RESET -> VoiceState.IDLE
}
