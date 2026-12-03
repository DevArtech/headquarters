package com.headquarters.garth.car.voice

import com.headquarters.garth.car.voice.VoiceEvent.*
import com.headquarters.garth.car.voice.VoiceState.*
import org.junit.Assert.assertEquals
import org.junit.Test

class VoiceStateTest {
    /** Every pair that changes state. Anything not listed must leave the state alone. */
    private val moves: Map<Pair<VoiceState, VoiceEvent>, VoiceState> = buildMap {
        for (from in VoiceState.entries) {
            put(from to TALK_TAPPED, if (from == LISTENING) TRANSCRIBING else LISTENING)
            put(from to FAILED, ERROR)
            put(from to RESET, IDLE)
        }
        put(LISTENING to SPEECH_ENDED, TRANSCRIBING)
        put(TRANSCRIBING to TRANSCRIPT_READY, THINKING)
        put(THINKING to REPLY_READY, SPEAKING)
        put(IDLE to ANNOUNCEMENT_STARTED, SPEAKING)
        put(SPEAKING to REPLY_FINISHED, IDLE)
        put(ERROR to ERROR_SHOWN, IDLE)
    }

    @Test
    fun `every state and event pair follows the table`() {
        for (state in VoiceState.entries) {
            for (event in VoiceEvent.entries) {
                assertEquals("$state + $event", moves[state to event] ?: state, state.next(event))
            }
        }
    }

    @Test
    fun `a normal turn walks every state back to idle`() {
        val path = listOf(TALK_TAPPED, SPEECH_ENDED, TRANSCRIPT_READY, REPLY_READY, REPLY_FINISHED)
            .runningFold(IDLE) { state, event -> state.next(event) }
        assertEquals(listOf(IDLE, LISTENING, TRANSCRIBING, THINKING, SPEAKING, IDLE), path)
    }
}
