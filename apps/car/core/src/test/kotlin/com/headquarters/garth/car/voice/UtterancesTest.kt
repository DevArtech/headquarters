package com.headquarters.garth.car.voice

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/** The phone's voice: words for a reply that's gone are never started, and a stop touches only its owner's words. */
class UtterancesTest {
    private var engineStops = 0
    private val book = Utterances(stopEngine = { engineStops++ })
    private val oldReply = Any()
    private val newReply = Any()
    private val errors = Any()

    @Test
    fun `words for a reply that Talk has already stopped are never started`() {
        var done = 0
        val id = book.begin(oldReply, current = false) { done++ }
        assertNull("nothing for the engine to say", id)
        assertEquals("and nothing stopped", 0, engineStops)
        assertEquals(0, done)
    }

    @Test
    fun `an old reply's late stop doesn't cut off newer words`() {
        val old = book.begin(oldReply, current = true) {}!!
        book.finish(old) // the engine moved on: the new words flushed the old ones
        var newDone = 0
        val fresh = book.begin(newReply, current = true) { newDone++ }!!
        book.stop(oldReply) // the old reply's worker catching up
        assertEquals("the engine wasn't stopped", 0, engineStops)
        book.finish(fresh)
        assertEquals("the newer words finished as usual", 1, newDone)
    }

    @Test
    fun `stopping the error words leaves a reply's words alone`() {
        var replyDone = 0
        val reply = book.begin(newReply, current = true) { replyDone++ }!!
        book.stop(errors)
        assertEquals(0, engineStops)
        book.finish(reply)
        assertEquals(1, replyDone)
    }

    @Test
    fun `stopping the owner of the words being said stops the engine, and their callback never comes`() {
        var done = 0
        val id = book.begin(oldReply, current = true) { done++ }!!
        book.stop(oldReply)
        assertEquals(1, engineStops)
        book.finish(id) // the engine reporting the stop
        assertEquals(0, done)
    }

    @Test
    fun `stopping an owner whose words were flushed forgets them without touching the engine`() {
        var oldDone = 0
        book.begin(oldReply, current = true) { oldDone++ }!!
        var newDone = 0
        val fresh = book.begin(newReply, current = true) { newDone++ }!!
        book.stop(oldReply)
        assertEquals("the engine is on the newer words", 0, engineStops)
        book.finish(fresh)
        assertEquals(1, newDone)
        assertEquals(0, oldDone)
    }

    @Test
    fun `words the engine never reports on are stopped at their limit and count as done`() {
        var done = 0
        val id = book.begin(errors, current = true) { done++ }!!
        book.expire(id)
        assertEquals(1, engineStops)
        assertEquals(1, done)
        book.expire(id) // a second limit, or a late report, changes nothing
        book.finish(id)
        assertEquals(1, done)
        assertEquals(1, engineStops)
    }

    @Test
    fun `the limit of words already flushed doesn't stop newer ones`() {
        var oldDone = 0
        val old = book.begin(oldReply, current = true) { oldDone++ }!!
        book.begin(newReply, current = true) {}
        book.expire(old)
        assertEquals(0, engineStops)
        assertEquals(1, oldDone)
    }
}
