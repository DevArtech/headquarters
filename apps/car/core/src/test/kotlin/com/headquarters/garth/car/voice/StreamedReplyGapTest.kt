package com.headquarters.garth.car.voice

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

/** A gap in a reply is judged by what's actually been played, never by the clock while the camera holds it. */
class StreamedReplyGapTest {
    private val reply = StreamedReply()
    private var drops = 0

    @Test
    fun `speech held by a pause is no gap, however long, and the gap comes once it has played`() {
        var polls = 0
        var paused = true
        var unheard = 4_000L
        val next = reply.nextOrGap(
            paused = {
                polls++
                if (polls == 500) paused = false // the camera goes after a long while
                paused
            },
            unheardFrames = {
                unheard = (unheard - 1_000).coerceAtLeast(0) // playing again, it drains
                unheard
            },
            stopped = { false },
            dropStuck = { drops++ },
            pollMillis = 1,
        )
        assertNull(next)
        assertTrue("not before the pause was over", polls >= 500)
        assertEquals("and only once all of it was heard", 0L, unheard)
        assertEquals("a track that played out is left alone", 0, drops)
    }

    @Test
    fun `a sentence that comes while the last still plays leaves no gap`() {
        var checks = 0
        val clip = StreamedReply.Part.Words("next")
        val next = reply.nextOrGap(
            paused = { false },
            unheardFrames = {
                if (++checks == 3) reply.add(clip)
                1_000L - checks // still playing
            },
            stopped = { false },
            dropStuck = { drops++ },
            pollMillis = 1,
        )
        assertSame(clip, (next as StreamedReply.Next.Play).part)
        assertEquals(0, drops)
    }

    @Test
    fun `a stuck track's queued audio is dropped before the gap, so it can't play once the focus has gone`() {
        var queued = 700L // frames written that the track isn't playing
        val next = reply.nextOrGap(
            paused = { false },
            unheardFrames = { queued },
            stopped = { false },
            dropStuck = {
                drops++
                queued = 0 // what a dropped track has left to play
            },
            pollMillis = 1,
            stuckMillis = 5,
        )
        assertNull("a gap, so the focus may go", next)
        assertEquals("but only after what it held was thrown away", 1, drops)
        assertEquals(0L, queued)
    }

    @Test
    fun `a stuck count while paused is no gap and drops nothing`() {
        var polls = 0
        val next = reply.nextOrGap(
            paused = { true },
            unheardFrames = { 700L },
            stopped = { ++polls > 200 },
            dropStuck = { drops++ },
            pollMillis = 1,
            stuckMillis = 5,
        )
        assertNull(next)
        assertEquals("the camera's pause is never taken for a stuck track", 0, drops)
    }

    @Test
    fun `stopping ends the wait at once`() {
        assertNull(reply.nextOrGap(paused = { true }, unheardFrames = { 700L }, stopped = { true }, dropStuck = { drops++ }))
        assertNull(reply.nextAfterGap(90_000, paused = { false }, stopped = { true }))
        assertEquals(0, drops)
    }

    @Test
    fun `after a gap, nothing for the limit ends the reply`() {
        assertEquals(StreamedReply.Next.End, reply.nextAfterGap(5, paused = { false }, stopped = { false }, pollMillis = 1))
    }

    @Test
    fun `time paused in the wait after a gap doesn't count, so the camera's two minutes still apply`() {
        var polls = 0
        val clip = StreamedReply.Part.Words("after the camera")
        val next = reply.nextAfterGap(
            waitMillis = 10,
            paused = {
                polls++
                if (polls == 300) reply.add(clip) // the camera goes and the next sentence comes, long past the limit
                polls < 300
            },
            stopped = { false },
            pollMillis = 1,
        )
        assertSame("the reply wasn't ended while paused", clip, (next as StreamedReply.Next.Play).part)
    }
}
