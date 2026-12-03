package com.headquarters.garth.car.voice

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** A speaker that stops taking samples can't hold the focus for good, and the phone's voice is never heard during a lend. */
class PlaybackTest {
    private var slept = 0L
    private val sleep: (Long) -> Unit = { slept += it }

    @Test
    fun `a speaker that takes nothing, not held, stalls once the limit passes`() {
        var offered = 0
        val outcome = writeWithProgress(
            1_000,
            write = { from -> if (from < 400) 400.also { offered++ } else 0 }, // takes some, then nothing more
            paused = { false },
            stopped = { false },
            sleep = sleep,
            stallMillis = 3_000,
        )
        assertEquals(WriteOutcome.STALLED, outcome)
        assertEquals(1, offered)
        assertEquals("bounded by the limit, measured from the last progress", 3_000L - 10, slept)
    }

    @Test
    fun `time held for the camera isn't a stall, and progress after it finishes the clip`() {
        var calls = 0
        val outcome = writeWithProgress(
            1_000,
            write = { if (++calls < 2_000) 0 else 1_000 }, // nothing for 20 s while held
            paused = { calls < 2_000 },
            stopped = { false },
            sleep = sleep,
            stallMillis = 3_000,
        )
        assertEquals(WriteOutcome.WRITTEN, outcome)
        assertTrue(slept > 3_000)
    }

    @Test
    fun `a full buffer that keeps draining is no stall`() {
        var calls = 0
        val outcome = writeWithProgress(
            10_000,
            write = { if (++calls % 100 == 0) 100 else 0 }, // a second's wait between each bite
            paused = { false },
            stopped = { false },
            sleep = sleep,
            stallMillis = 3_000,
        )
        assertEquals(WriteOutcome.WRITTEN, outcome)
    }

    @Test
    fun `stopped and refused end the write at once`() {
        assertEquals(WriteOutcome.STOPPED, writeWithProgress(10, { 0 }, { false }, { true }, sleep))
        assertEquals(WriteOutcome.REFUSED, writeWithProgress(10, { -3 }, { false }, { false }, sleep))
    }

    @Test
    fun `the phone's voice cut off by a lend is said again, whole, once the lend is over`() {
        var paused = false
        val attempts = mutableListOf<String>()
        var waits = 0
        val said = sayWhole(
            "Turn left at the lights.",
            paused = { paused },
            stopped = { false },
            waitWhilePaused = {
                waits++
                paused = false // the camera goes
            },
            speak = { text, interrupted ->
                attempts += text
                if (attempts.size == 1) {
                    paused = true // the camera comes up mid-sentence
                    assertTrue("the voice is told to stop", interrupted())
                    false
                } else {
                    assertFalse(interrupted())
                    true
                }
            },
        )
        assertTrue(said)
        assertEquals(listOf("Turn left at the lights.", "Turn left at the lights."), attempts)
        assertEquals(2, waits)
    }

    @Test
    fun `the phone's voice says nothing once the reply is stopped, even mid-lend`() {
        var stopped = false
        var spoken = 0
        val said = sayWhole(
            "Never heard.",
            paused = { true },
            stopped = { stopped },
            waitWhilePaused = { stopped = true }, // the lend outlasted its two minutes and the reply was stopped
            speak = { _, _ ->
                spoken++
                true
            },
        )
        assertFalse(said)
        assertEquals(0, spoken)
    }
}
