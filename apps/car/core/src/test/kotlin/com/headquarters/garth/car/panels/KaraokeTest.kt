package com.headquarters.garth.car.panels

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test

class KaraokeTest {
    private val frameJson = """{"panels":[{"id":"ui_car_karaoke","title":"♪ Dracula · Tame Impala","createdAt":1,"updatedAt":2,"blocks":[
        {"type":"lyrics","title":"Dracula","artist":"Tame Impala","durationMs":214000,"synced":true,
         "anchor":{"progressMs":4000,"atEpochMs":100000,"playing":true},
         "lines":[{"t":5000,"text":"three four","w":[5000,6000]},{"t":1000,"text":"one two","w":[1000,2000]},{"t":9000,"text":"","w":[]}]}]}],"sentAt":100500}"""

    private fun lyrics(json: String = frameJson): Block.Lyrics = PanelParser.parseSet(json, receivedAt = 103_500)!!.single().blocks.single() as Block.Lyrics

    @Test
    fun `a lyrics block parses, sorted, with its anchor turned into the phone's clock`() {
        val b = lyrics()
        assertEquals("Dracula", b.title)
        assertEquals("Tame Impala", b.artist)
        assertEquals(listOf(1000L, 5000L, 9000L), b.lines.map { it.t })
        assertEquals(listOf(1000L, 2000L), b.lines[0].words)
        assertEquals(4000L, b.progressMs)
        // the phone's clock is 3000 ms ahead of HQ's
        assertEquals(103_000L, b.anchorMs)
        assertTrue(b.playing)
        assertTrue(b.synced)
        assertEquals(214_000L, b.durationMs)
        assertFalse("the full view unless asked", b.linesOnly)
        assertTrue(lyrics(frameJson.replace("\"synced\":true,", "\"synced\":true,\"linesOnly\":true,")).linesOnly)
        val noSent = PanelParser.parseSet(frameJson.replace(",\"sentAt\":100500", ""), receivedAt = 5)!!.single().blocks.single() as Block.Lyrics
        assertEquals("no sentAt: taken as is", 100_000L, noSent.anchorMs)
    }

    @Test
    fun `the current line and word follow the clock, and stand still when paused`() {
        val b = lyrics()
        assertEquals(4000L, Karaoke.position(b, 103_000))
        assertEquals(6500L, Karaoke.position(b, 105_500))
        assertEquals("a clock before the anchor doesn't go back", 4000L, Karaoke.position(b, 90_000))
        assertEquals(214_000L, Karaoke.position(b, 10_000_000))
        assertEquals(4000L, Karaoke.position(b.copy(playing = false), 500_000))
        assertEquals(-1, Karaoke.currentLine(b.lines, 999))
        assertEquals(0, Karaoke.currentLine(b.lines, 1000))
        assertEquals(1, Karaoke.currentLine(b.lines, 6500))
        assertEquals(2, Karaoke.currentLine(b.lines, 99_999))
        assertEquals(-1, Karaoke.currentWord(b.lines[1], 4999))
        assertEquals(0, Karaoke.currentWord(b.lines[1], 5000))
        assertEquals(1, Karaoke.currentWord(b.lines[1], 8000))
        assertEquals("times that don't match the words: no word", -1, Karaoke.currentWord(LyricLine(0, "a b c", listOf(0, 1)), 5))
        assertEquals("no times: no word", -1, Karaoke.currentWord(LyricLine(0, "a b"), 5))
    }

    @Test
    fun `a line's end lets the highlight go, and is parsed from e`() {
        val b = lyrics(frameJson.replace("\"w\":[5000,6000]}", "\"w\":[5000,6000],\"e\":7000}"))
        assertEquals(7000L, b.lines[1].end)
        assertEquals("no e: no end", 0L, b.lines[0].end)
        assertEquals(1, Karaoke.currentWord(b.lines[1], 6999))
        assertEquals("sung: no word until the next line", -1, Karaoke.currentWord(b.lines[1], 7000))
        assertEquals("without an end the last word stays", 1, Karaoke.currentWord(b.lines[0].copy(words = listOf(1000, 2000)), 4999))
    }

    @Test
    fun `a slow frame's delay isn't taken for clock offset, and a phone clock off by seconds is corrected`() {
        val sync = ClockSync()
        // the phone's clock is 2000 ms behind HQ's; frames take 40 ms, one takes 3 s
        assertEquals(-1960L, sync.ahead(receivedAt = 98_040, sentAt = 100_000))
        assertEquals("a slow frame keeps the best offset", -1960L, sync.ahead(receivedAt = 103_000 - 2000 + 3000, sentAt = 103_000))
        assertEquals("a quicker one improves it", -1985L, sync.ahead(receivedAt = 104_015 - 2000, sentAt = 104_000))
        // through the parser: an anchor at HQ's 100000 is the phone's 98015, whatever this frame's own delay
        val later = frameJson.replace("\"sentAt\":100500", "\"sentAt\":105000")
        val slow = PanelParser.parseSet(later, receivedAt = 105_000 - 2000 + 3000, sync = sync)!!.single().blocks.single() as Block.Lyrics
        assertEquals(98_015L, slow.anchorMs)
        assertEquals("so the position by the phone's clock is right", 4000L + 2000L, Karaoke.position(slow, 98_015 + 2000))
        // old samples age out of the window, so a phone clock set forward is followed
        assertEquals(1000L, sync.ahead(receivedAt = 400_000, sentAt = 399_000))
        // a phone clock set back shows at once
        assertEquals(-5000L, sync.ahead(receivedAt = 395_000, sentAt = 400_000))
    }

    @Test
    fun `a corrected anchor is eased into, never backwards, and a seek or a new song jumps`() {
        val s = KaraokeSmoother(slew = 0.25, maxEaseMs = 1500)
        val b = block().copy(progressMs = 10_000, anchorMs = 0)
        assertEquals(10_000L, s.position(b, 0))
        assertEquals(11_000L, s.position(b, 1000))
        // HQ says playback is 400 ms further on than the car thought: no jump, it catches up at a quarter of real time
        val ahead = b.copy(progressMs = 11_400, anchorMs = 1000)
        assertEquals(11_000L, s.position(ahead, 1000))
        assertEquals(11_000L + 1000 + 250, s.position(ahead, 2000))
        assertEquals("caught up", 13_400L, s.position(ahead, 3000))
        assertEquals(14_400L, s.position(ahead, 4000))
        // 400 ms behind: it slows, never going back
        val behind = ahead.copy(progressMs = 14_000, anchorMs = 4000)
        var last = s.position(behind, 4000)
        assertEquals(14_400L, last)
        for (t in 4100L..6000L step 100) {
            val p = s.position(behind, t)
            assertTrue("never backwards", p >= last)
            last = p
        }
        assertEquals(16_000L, s.position(behind, 6000))
        assertEquals("a seek jumps", 60_000L, s.position(behind.copy(progressMs = 60_000, anchorMs = 6000), 6000))
        assertEquals("a new song jumps", 300L, s.position(behind.copy(title = "Other", progressMs = 300, anchorMs = 6000), 6000))
    }

    // ── on the car's screen ──

    private val screens = mapOf("full screen" to Box(22f, 22f, 800f, 405f), "dashboard card" to Box(0f, 22f, 465f, 405f))
    private val long = "an extremely long line of lyrics that goes on and on well past the width of any car screen there is, and then some more words"

    private fun block(text: String = "three four", playing: Boolean = true, synced: Boolean = true, lines: List<LyricLine>? = null, note: String? = null, linesOnly: Boolean = false) = Block.Lyrics(
        "Dracula", "Tame Impala",
        lines ?: listOf(
            LyricLine(1000, "one two", listOf(1000, 2000)),
            LyricLine(3000, "the line before", listOf(3000, 3400, 3800)),
            LyricLine(5000, text, Karaoke.words(text).mapIndexed { i, _ -> 5000L + i * 200 }),
            LyricLine(9000, ""),
            LyricLine(10000, "after the break", listOf(10000, 10300, 10600)),
            LyricLine(12000, long, Karaoke.words(long).map { 12000L }),
        ),
        progressMs = 0, anchorMs = 0, playing = playing, durationMs = 200_000, synced = synced, note = note, linesOnly = linesOnly,
    )

    private fun boxOn(visible: Box): Box {
        val deck = PanelDeck().apply { update(listOf(Panel("ui_car_karaoke", "♪ Dracula · Tame Impala", listOf(block()), 0, 0))) }
        val f = SceneBuilder(FixedPitch, 1f).build(800, 405, visible, deck).frame!!
        val op = f.laid.ops.single() as Op.Lyrics
        assertEquals("the lyrics get the whole viewport", f.viewport.width, op.box.width, 0.5f)
        return op.box
    }

    /** Every op inside the viewport, with nothing to scroll. */
    private fun assertInside(where: String, ops: List<Op>, w: Float, h: Float) {
        assertTrue("$where: something is drawn", ops.isNotEmpty())
        for (op in ops) when (op) {
            is Op.Text -> {
                val top = op.baseline - FixedPitch.ascent(op.font)
                assertTrue("$where: '${op.text}' at ${op.x},$top in ${w}x$h", op.x >= -0.5f && top >= -0.5f && op.x + FixedPitch.width(op.text, op.font) <= w + 0.5f && top + FixedPitch.lineHeight(op.font) <= h + 0.5f)
            }
            is Op.Rect -> assertTrue("$where: ${op.box}", op.box.l >= -0.5f && op.box.t >= -0.5f && op.box.r <= w + 0.5f && op.box.b <= h + 0.5f)
            else -> throw AssertionError("$where: unexpected $op")
        }
    }

    @Test
    fun `the full view, always when on, the current line and word, with lines around it, at full screen and in the card`() {
        for ((where, visible) in screens) {
            val box = boxOn(visible)
            val view = LyricsView(FixedPitch, 1f)
            for (pos in listOf(0L, 1000L, 3500L, 5250L, 9500L, 12_500L, 150_000L)) {
                val fr = view.frame(block(), pos, box.width, box.height)
                assertInside("$where at $pos", fr.ops, box.width, box.height)
                val lines = fr.ops.filterIsInstance<Op.Text>().map { it.baseline }.distinct()
                assertTrue("$where at $pos: 3 to 5 lines, ${lines.size}", lines.size in 2..6)
            }
            val at = view.frame(block(), 5250, box.width, box.height)
            val texts = at.ops.filterIsInstance<Op.Text>()
            assertEquals(2, at.line)
            assertEquals(1, at.word)
            assertEquals("$where: the current word is highlighted", listOf("four"), texts.filter { it.ink == Ink.CYAN }.map { it.text })
            assertEquals(listOf("three"), texts.filter { it.ink == Ink.TEXT }.map { it.text })
            assertTrue("$where: the lines before and after, dimmed", texts.any { it.ink == Ink.MUTED && it.text == "the line before" } && texts.any { it.ink == Ink.MUTED && it.text == "♪" })
            assertNotNull(at.ops.filterIsInstance<Op.Rect>().singleOrNull())
            // the word moves along the line
            assertEquals(0, view.frame(block(), 5100, box.width, box.height).word)
        }
    }

    @Test
    fun `lines only, when asked for, the current line alone, no word moving`() {
        for ((where, visible) in screens) {
            val box = boxOn(visible)
            val view = LyricsView(FixedPitch, 1f)
            val calm = block(linesOnly = true)
            val a = view.frame(calm, 5000, box.width, box.height)
            assertInside(where, a.ops, box.width, box.height)
            assertEquals("$where: the same frame all through the line", a, view.frame(calm, 5600, box.width, box.height))
            assertEquals(-1, a.word)
            assertTrue(a.ops.none { it is Op.Rect })
            assertEquals(listOf("three", "four"), a.ops.filterIsInstance<Op.Text>().map { it.text })
            assertTrue(a.ops.filterIsInstance<Op.Text>().all { it.ink == Ink.TEXT })
            assertFalse("the next line", a == view.frame(calm, 9000, box.width, box.height))
        }
    }

    @Test
    fun `a line too long takes two rows ending in an ellipsis, in either view and size`() {
        for ((where, visible) in screens) {
            val box = boxOn(visible)
            for (linesOnly in listOf(false, true)) {
                val fr = LyricsView(FixedPitch, 1f).frame(block(linesOnly = linesOnly), 12_500, box.width, box.height)
                assertInside("$where, lines only $linesOnly", fr.ops, box.width, box.height)
                val current = fr.ops.filterIsInstance<Op.Text>().filter { it.font == Font.LYRIC }
                assertEquals("$where: two rows", 2, current.map { it.baseline }.distinct().size)
                assertTrue(current.last().text.endsWith("…"))
            }
        }
    }

    @Test
    fun `paused says so, and no synced lyrics shows the note or short plain lyrics, all fitted`() {
        for ((where, visible) in screens) {
            val box = boxOn(visible)
            val view = LyricsView(FixedPitch, 1f)
            val paused = view.frame(block(playing = false), 5250, box.width, box.height)
            assertInside("$where paused", paused.ops, box.width, box.height)
            assertTrue(paused.ops.filterIsInstance<Op.Text>().any { it.text == "Paused" })
            val none = view.frame(block(synced = false, lines = emptyList(), note = "No synced lyrics"), 0, box.width, box.height)
            assertInside("$where none", none.ops, box.width, box.height)
            assertEquals(listOf("No synced lyrics"), none.ops.filterIsInstance<Op.Text>().map { it.text })
            val plain = (1..30).map { LyricLine(0, "plain line $it") }
            val still = view.frame(block(synced = false, lines = plain, note = "No synced lyrics"), 0, box.width, box.height)
            assertInside("$where plain", still.ops, box.width, box.height)
            assertTrue("$where: says there's more", still.ops.filterIsInstance<Op.Text>().any { it.ink == Ink.AMBER })
        }
    }

    @Test
    fun `karaoke's updates don't bring back panels the operator put away, but a new panel does`() {
        val deck = PanelDeck()
        val k = Panel("ui_car_karaoke", "♪", listOf(block()), 0, 1)
        deck.update(listOf(k))
        deck.hide()
        deck.update(listOf(k.copy(updatedAt = 2)))
        assertTrue(deck.hidden)
        deck.update(listOf(Panel("other", "x", listOf(Block.Text("hi")), 3, 3), k.copy(updatedAt = 4)))
        assertFalse(deck.hidden)
    }
}
