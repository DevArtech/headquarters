package com.headquarters.garth.car.panels

import com.headquarters.garth.car.voice.CarLinkApi
import com.headquarters.garth.car.voice.AnnouncementFrame
import com.headquarters.garth.car.voice.AnnouncementOutcome
import com.headquarters.garth.car.voice.HqException
import com.headquarters.garth.car.voice.TurnError
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class DeckTest {
    private val deck = PanelDeck()
    private fun p(id: String, updated: Long = 0, vararg blocks: Block) = Panel(id, "Panel $id", blocks.toList().ifEmpty { listOf(Block.Text("x")) }, 0, updated)
    private val builder = SceneBuilder(FixedPitch, 1f)

    @Test
    fun `a new panel comes to the front, an update stays put, a closed one goes`() {
        deck.update(listOf(p("a")))
        assertEquals("a", deck.current?.id)
        deck.update(listOf(p("b"), p("a")))
        assertEquals("b", deck.current?.id)
        deck.next()
        assertEquals("a", deck.current?.id)
        deck.update(listOf(p("b", updated = 5), p("a")))
        assertEquals("an update elsewhere doesn't move the page", "a", deck.current?.id)
        deck.update(listOf(p("b", updated = 5)))
        assertEquals("b", deck.current?.id)
        deck.update(emptyList())
        assertNull(deck.current)
    }

    @Test
    fun `hidden panels come back for a new one or an update, not for a task's status`() {
        deck.update(listOf(p("a")))
        deck.hide()
        assertNull(deck.current)
        deck.update(listOf(p("a", 0, Block.TaskCard("t", "T", "done", null))))
        assertNull("the same panel, re-sent with a task's new status", deck.current)
        deck.update(listOf(p("a", updated = 9)))
        assertEquals("a", deck.current?.id)
        deck.hide()
        deck.update(listOf(p("c"), p("a", updated = 9)))
        assertEquals("c", deck.current?.id)
    }

    @Test
    fun `wide screens put the panel beside the orb, narrow ones over it, inside the visible area`() {
        val visible = Box(22f, 22f, 800f, 405f)
        val wide = builder.areas(800, 405, visible, panel = true)
        assertFalse(wide.narrow)
        assertTrue(wide.panel!!.l >= wide.orb.r && wide.panel!!.t >= visible.t && wide.panel!!.r <= visible.r)
        val narrow = builder.areas(800, 405, Box(0f, 22f, 465f, 405f), panel = true)
        assertTrue(narrow.narrow)
        assertTrue(narrow.panel!!.width > 400f)
        assertNull(builder.areas(800, 405, visible, panel = false).panel)
    }

    @Test
    fun `taps on buttons say their words, the controls page and hide, outside is Talk`() {
        deck.update(listOf(p("b", 0, Block.Actions(listOf(Action("Send", "yes, send it")))), p("a")))
        val scene = builder.build(800, 405, Box(0f, 0f, 800f, 405f), deck)
        val f = scene.frame!!
        assertEquals("1 / 2", f.pageText)
        val button = f.laid.hits.single().box.offset(f.viewport.l, f.viewport.t)
        assertEquals(TapOutcome.Say("yes, send it"), scene.tap(button.l + 5, button.t + 5, deck))
        // the button is along the bottom, the full width: its top left is clear of it
        assertTrue(button.t > f.viewport.t + 10)
        assertEquals("on the panel but no button", TapOutcome.Handled, scene.tap(f.viewport.l + 5, f.viewport.t + 5, deck))
        assertEquals(TapOutcome.Talk, scene.tap(scene.areas.orb.l + 5, 200f, deck))
        assertEquals(TapOutcome.Handled, scene.tap(f.next!!.l + 5, f.next!!.t + 5, deck))
        assertEquals("a", deck.current?.id)
        val again = builder.build(800, 405, Box(0f, 0f, 800f, 405f), deck)
        assertEquals(TapOutcome.Handled, again.tap(again.frame!!.hide.l + 5, again.frame!!.hide.t + 5, deck))
        assertNull(deck.current)
        val hidden = builder.build(800, 405, Box(0f, 0f, 800f, 405f), deck)
        assertNotNull(hidden.chip)
        assertEquals("Show 2 panels", hidden.chipText)
        assertEquals(TapOutcome.Talk, hidden.tap(100f, 100f, deck))
        assertEquals(TapOutcome.Handled, hidden.tap(hidden.chip!!.l + 2, hidden.chip!!.t + 2, deck))
        assertEquals("a", deck.current?.id)
    }

    @Test
    fun `a long panel's button is on screen with nothing to scroll, and hit where it's drawn`() {
        val blocks: List<Block> = List(30) { Block.Text("line $it") } + Block.Actions(listOf(Action("Go", "go on")))
        deck.update(listOf(p("a", 0, *blocks.toTypedArray())))
        for (visible in listOf(Box(22f, 22f, 800f, 405f), Box(0f, 22f, 465f, 405f))) {
            val scene = builder.build(800, 405, visible, deck)
            val f = scene.frame!!
            assertTrue(f.laid.height <= f.viewport.height + 0.5f)
            assertTrue("it says something was left off", f.laid.cut)
            val button = f.laid.hits.single().box.offset(f.viewport.l, f.viewport.t)
            assertTrue("whole and on screen", button.t >= f.viewport.t && button.b <= f.viewport.b + 0.5f)
            assertEquals(TapOutcome.Say("go on"), scene.tap(button.l + 3, button.t + 3, deck))
        }
    }

    @Test
    fun `on a very short screen the button is kept first, the title takes one line, and the title says what was left off`() {
        // 465 by 116 at a unit of 0.75: a two-line title leaves 16.8 under it, a one-line title 45.4, and the button is 44
        val small = SceneBuilder(FixedPitch, 0.75f)
        val buy = Block.Actions(listOf(Action("Buy now", "buy it")))
        deck.update(listOf(Panel("a", "Anker 737 Power Bank, the one to buy for the car", listOf(Block.Text("the details"), buy), 0, 0)))
        val scene = small.build(465, 116, Box(0f, 0f, 465f, 116f), deck)
        val f = scene.frame!!
        assertEquals("one line of title", 1, f.titleLines.size)
        val button = f.laid.hits.single()
        assertTrue("whole in the viewport: ${button.box} in ${f.viewport}", button.box.t >= 0f && button.box.b <= f.viewport.height + 0.5f)
        assertTrue("full size", button.box.height >= PanelLayout.MIN_BUTTON_HEIGHT * 0.75f && button.box.width >= PanelLayout.MIN_BUTTON_WIDTH * 0.75f)
        val onScreen = button.box.offset(f.viewport.l, f.viewport.t)
        assertEquals(TapOutcome.Say("buy it"), scene.tap(onScreen.l + 3, onScreen.t + 3, deck))
        // no room for the line among the content, so it's in the title's place
        assertTrue(f.titleIsNote)
        assertTrue(f.titleLines.single().pieces.joinToString("") { it.second.text }.startsWith("More on the"))

        // with room, the title keeps its two lines and its own words
        val roomy = SceneBuilder(FixedPitch, 1f).build(800, 405, Box(22f, 22f, 800f, 405f), deck).frame!!
        assertEquals(2, roomy.titleLines.size)
        assertFalse(roomy.titleIsNote)
    }

    @Test
    fun `the stream delivers each set, skips a bad frame, and comes back after a drop`() {
        val delivered = mutableListOf<List<Panel>>()
        val pauses = mutableListOf<Long>()
        var connections = 0
        lateinit var stream: PanelStream
        val api = object : CarLinkApi {
            override fun panels(onEvent: (String?) -> Boolean) {
                connections++
                if (connections == 1) {
                    onEvent("""{"panels":[{"id":"a","title":"A","blocks":[{"type":"text","text":"hi"}]}]}""")
                    onEvent("garbage")
                    onEvent(null)
                    throw HqException(TurnError.HQ_UNREACHABLE)
                }
                onEvent("""{"panels":[]}""")
                stream.stop()
            }
            override fun announcements(since: Long, onEvent: (AnnouncementFrame?) -> Boolean) = Unit
            override fun acknowledge(id: Long, outcome: AnnouncementOutcome) = Unit
            override fun alive() = Unit
            override fun presence(inCar: Boolean) = Unit
            override fun speech(text: String) = ByteArray(0)
            override fun abort() = Unit
        }
        stream = PanelStream(api = { api }, deliver = { delivered += it }, spawn = { it() }, pause = { pauses += it })
        stream.start()
        assertEquals(2, connections)
        assertEquals(listOf(listOf("a"), emptyList()), delivered.map { s -> s.map { it.id } })
        assertEquals(listOf(1_000L), pauses)
    }
}
