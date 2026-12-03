package com.headquarters.garth.car.panels

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** Every character is half its font size wide, so the sums are easy. */
object FixedPitch : Measure {
    fun size(font: Font) = when (font) {
        Font.HEADING -> 26f
        Font.TITLE -> 22f
        Font.STAT, Font.LYRIC -> 30f
        Font.LYRIC_SIDE -> 22f
        Font.SMALL, Font.SMALL_BOLD -> 16f
        else -> 20f
    }

    override fun width(text: String, font: Font) = text.length * size(font) / 2
    override fun lineHeight(font: Font) = size(font) * 1.3f
    override fun ascent(font: Font) = size(font)
}

class LayoutTest {
    private val layout = PanelLayout(FixedPitch, 1f)
    private fun text(laid: Laid) = laid.ops.filterIsInstance<Op.Text>()
    private fun panel(vararg blocks: Block) = Panel("p", "t", blocks.toList(), 0, 0)

    @Test
    fun `text wraps by words at the width, and nothing is lost`() {
        // 10 px a character: 100 px holds 10
        val lines = layout.wrap(listOf(Span("the quick brown fox jumps", Font.BODY)), 100f)
        assertEquals(listOf("the quick", "brown fox", "jumps"), lines.map { l -> l.pieces.joinToString("") { it.second.text }.trim() })
    }

    @Test
    fun `a word longer than the line breaks where it must`() {
        val lines = layout.wrap(listOf(Span("abcdefghijklmnopqrstuvwxy", Font.BODY)), 100f)
        assertEquals(listOf("abcdefghij", "klmnopqrst", "uvwxy"), lines.map { l -> l.pieces.joinToString("") { it.second.text } })
    }

    @Test
    fun `a message keeps its spaces and blank lines exactly`() {
        val lines = layout.wrap(listOf(Span("  hi\n\nthere", Font.BODY)), 400f, keepSpaces = true)
        assertEquals(listOf("  hi", "", "there"), lines.map { l -> l.pieces.joinToString("") { it.second.text } })
        val laid = layout.layout(panel(Block.Message(Direction.INCOMING, "Ava", "Signal", "3:04 PM", "**not bold**")), 500f)
        assertTrue("no markdown in a message", text(laid).any { it.text == "**not" && it.font == Font.BODY })
    }

    @Test
    fun `bold and code spans come from the text block's markup`() {
        assertEquals(
            listOf(Span("a ", Font.BODY), Span("b", Font.BOLD), Span(" c ", Font.BODY), Span("d", Font.MONO)),
            PanelLayout.rich("a **b** c `d`"),
        )
        assertEquals(listOf(Span("2 ** 3", Font.BODY)), PanelLayout.rich("2 ** 3"))
    }

    @Test
    fun `table columns fill the width when they fit, and share it when they don't`() {
        assertEquals(listOf(100f, 300f), layout.columns(listOf(50f, 150f), 400f))
        val shared = layout.columns(listOf(50f, 900f, 900f), 400f)
        assertEquals(400f, shared.sum(), 0.01f)
        assertEquals(50f, shared[0], 0.01f)
        assertEquals(shared[1], shared[2], 0.01f)
    }

    @Test
    fun `every cell of a big table is drawn, wrapped into its column`() {
        val rows = (1..50).map { listOf("row $it", "a long value that will need to wrap in its column $it") }
        val laid = layout.layout(panel(Block.Table(listOf("Name", "Value"), rows)), 300f)
        val words = text(laid).joinToString(" ") { it.text }
        for (i in 1..50) assertTrue("row $i", words.contains("column $i") || words.contains("$i"))
        assertTrue(laid.height > 50 * FixedPitch.lineHeight(Font.BODY))
    }

    @Test
    fun `chart values map onto round ticks`() {
        assertEquals(listOf(0.0, 5.0, 10.0, 15.0), layout.niceTicks(0.0, 13.0))
        assertEquals(listOf(-25.0, 0.0, 25.0, 50.0, 75.0, 100.0), layout.niceTicks(-20.0, 90.0))
        val laid = layout.layout(panel(Block.Chart(true, "Sales", listOf("a", "b", "c"), listOf(Series("s", listOf(1.0, null, 3.0))), null)), 400f)
        assertEquals("a gap draws no bar", 2, laid.ops.filterIsInstance<Op.Rect>().count { it.fill == Ink.CYAN })
        val line = layout.layout(panel(Block.Chart(false, null, listOf("a", "b", "c", "d"), listOf(Series("s", listOf(1.0, 2.0, null, 4.0))), null)), 400f)
        assertEquals("a gap breaks the line, and a lone point is still a dot", 1, line.ops.filterIsInstance<Op.Poly>().size)
        assertEquals(3, line.ops.filterIsInstance<Op.Dot>().size)
    }

    @Test
    fun `action buttons are hits big enough for a finger, with their words`() {
        val laid = layout.layout(panel(Block.Actions(listOf(Action("Send", "yes, send it"), Action("Cancel", "no, don't send it")))), 400f)
        assertEquals(listOf("yes, send it", "no, don't send it"), laid.hits.map { it.say })
        assertTrue(laid.hits.all { it.box.height >= 56f && it.box.width >= 96f })
        assertTrue("side by side when they fit", laid.hits[0].box.t == laid.hits[1].box.t)
    }

    @Test
    fun `an image takes the width at its own shape once its size is known`() {
        val sized = PanelLayout(FixedPitch, 1f, object : Media {
            override fun imageSize(source: String) = 400 to 200
        })
        val pic = sized.layout(panel(Block.Image("test-card", null)), 300f).ops.filterIsInstance<Op.Picture>().single()
        assertEquals(300f, pic.box.width, 0.01f)
        assertEquals(150f, pic.box.height, 0.01f)
        val tall = PanelLayout(FixedPitch, 1f, object : Media {
            override fun imageSize(source: String) = 100 to 1000
        }).layout(panel(Block.Image("x", null)), 300f).ops.filterIsInstance<Op.Picture>().single()
        assertEquals("a very tall picture is narrowed, never cropped", 900f, tall.box.height, 0.01f)
        assertEquals(90f, tall.box.width, 0.01f)
    }

    private val product = Block.Product(
        "test-card", null, "Anker 737 Power Bank", "24,000 mAh, 140 W", "$89.99",
        listOf("Rating" to "4.7 of 5", "Ships" to "Tomorrow"), "In stock",
    )

    @Test
    fun `a product's picture fills 40 percent on the left at its shape, its words beside it`() {
        val laid = PanelLayout(FixedPitch, 1f, object : Media {
            override fun imageSize(source: String) = 400 to 300
        }).layout(panel(product), 524f)
        val pic = laid.ops.filterIsInstance<Op.Picture>().single()
        // inner width 500, so the picture's column is 200
        assertEquals(200f, pic.box.width, 0.01f)
        assertEquals(150f, pic.box.height, 0.01f)
        val words = text(laid)
        assertTrue("all the text is right of the picture", words.all { it.x >= pic.box.r })
        assertTrue(words.map { it.text }.containsAll(listOf("$89.99", "Rating", "Tomorrow", "In")))
        assertTrue("it starts level with the picture", words.first().baseline < pic.box.b)
        // the card holds both columns
        val card = laid.ops.first() as Op.Rect
        assertTrue(card.box.b >= pic.box.b && card.box.b >= words.maxOf { it.baseline })
        assertEquals(laid.height, card.box.b, 0.01f)
    }

    @Test
    fun `a tall product picture keeps its shape under the height cap`() {
        val pic = PanelLayout(FixedPitch, 1f, object : Media {
            override fun imageSize(source: String) = 100 to 1000
        }).layout(panel(product), 524f).ops.filterIsInstance<Op.Picture>().single()
        assertEquals(PanelLayout.PRODUCT_MAX_HEIGHT, pic.box.height, 0.01f)
        assertEquals(22f, pic.box.width, 0.01f)
    }

    @Test
    fun `a product's picture has a placeholder's room before it arrives, or if it never does`() {
        val laid = layout.layout(panel(product), 524f)
        val pic = laid.ops.filterIsInstance<Op.Picture>().single()
        assertEquals(200f, pic.box.width, 0.01f)
        assertEquals(150f, pic.box.height, 0.01f)
    }

    @Test
    fun `long product text is cut short with an ellipsis, inside the column`() {
        val long = product.copy(
            title = "An extremely long product title that goes on and on about every single feature it has, and then some more besides",
            details = listOf("Description" to "word ".repeat(80)),
        )
        val laid = layout.layout(panel(long), 524f)
        val words = text(laid)
        assertTrue(words.count { it.text == "…" } >= 2)
        for (op in words) assertTrue(op.text, op.x + FixedPitch.width(op.text, op.font) <= 524f - 12f + 0.5f)
        // three lines of title at most, then two of the detail
        val titleLines = words.filter { it.font == Font.BOLD }.map { it.baseline }.distinct()
        assertEquals(3, titleLines.size)
        val detailLines = words.filter { it.font == Font.BODY || (it.font == Font.SMALL_BOLD && it.text == "…") }.map { it.baseline }.distinct()
        assertEquals(2, detailLines.size)
    }

    @Test
    fun `a narrow product card puts the picture on top`() {
        // inner width 256: 40% leaves under 150 for the text
        val laid = layout.layout(panel(product), 280f)
        val pic = laid.ops.filterIsInstance<Op.Picture>().single()
        assertEquals(256f, pic.box.width, 0.01f)
        assertTrue(text(laid).all { it.baseline > pic.box.b })
    }

    @Test
    fun `clamp leaves short text whole and cuts long text to its lines`() {
        val short = layout.clamp(listOf(Span("two words", Font.BODY)), 100f, 2)
        assertEquals(listOf("two words"), short.map { l -> l.pieces.joinToString("") { it.second.text }.trim() })
        val cut = layout.clamp(listOf(Span("the quick brown fox jumps over", Font.BODY)), 100f, 2)
        assertEquals(listOf("the quick", "brown fox…"), cut.map { l -> l.pieces.joinToString("") { it.second.text }.trim() })
    }

    @Test
    fun `every block type lays out with room`() {
        val all = panel(
            Block.Heading("H"), Block.Text("t"), Block.Callout(Tone.BAD, "x", "y"), Block.Stats(listOf(Stat("a", "1", null, null))),
            Block.Kv(listOf("k" to "v")), Block.Bullets(listOf("a"), false), Block.Steps(listOf(Step("s", "d", StepStatus.ACTIVE))),
            Block.Table(listOf("a"), listOf(listOf("b"))), Block.Chart(true, null, listOf("a"), listOf(Series("s", listOf(1.0))), "%"),
            Block.Progress("p", 5.0, 10.0, null), Block.Code("x", null), Block.TaskCard("t", "T", "done", null), Block.Actions(listOf(Action("a", "b"))),
            Block.Html("<p>x</p>", 100), Block.Message(Direction.SENT, "Ava", null, null, "m"), Block.Image("test-card", "alt"), Block.Unknown("new"),
            product,
        )
        val laid = layout.layout(all, 400f)
        assertTrue(laid.height > 18 * 20f)
        assertTrue(laid.ops.any { it is Op.Page })
        assertTrue(laid.ops.any { it is Op.Picture })
        // nothing is drawn beyond the width
        for (op in laid.ops.filterIsInstance<Op.Text>()) assertTrue(op.text, op.x + FixedPitch.width(op.text, op.font) <= 400.5f)
    }

    // ── fitting the car screen: nothing to scroll ──

    /** The operator's car: full screen and the dashboard card, as the host gives their visible areas. */
    private val carScreens = mapOf("full screen" to Box(22f, 22f, 800f, 405f), "dashboard card" to Box(0f, 22f, 465f, 405f))

    private fun sized(w: Int, h: Int) = object : Media {
        override fun imageSize(source: String) = w to h
    }

    /** The panel as the car would draw it on [visible]. */
    private fun onScreen(visible: Box, media: Media, vararg blocks: Block): PanelFrame {
        val deck = PanelDeck()
        deck.update(listOf(Panel("p", "Anker power banks for the car, the best three", blocks.toList(), 1, 1)))
        return SceneBuilder(FixedPitch, 1f, media).build(800, 405, visible, deck).frame!!
    }

    /** Everything drawn is inside the viewport, text at a readable size, and every button is whole, tappable and clear of the rest. */
    private fun assertFits(where: String, f: PanelFrame) {
        val w = f.viewport.width + 0.5f
        val h = f.viewport.height + 0.5f
        val laid = f.laid
        assertTrue("$where: height ${laid.height} in $h", laid.height <= h)
        fun inside(b: Box, what: String) = assertTrue("$where: $what $b outside ${f.viewport.width}x${f.viewport.height}", b.l >= -0.5f && b.t >= -0.5f && b.r <= w && b.b <= h)
        for (op in laid.ops) when (op) {
            is Op.Text -> {
                val s = FixedPitch.size(op.font) * op.scale
                inside(Box(op.x, op.baseline - s, op.x + FixedPitch.width(op.text, op.font) * op.scale, op.baseline + s * 0.3f), "text '${op.text}'")
                assertTrue("$where: '${op.text}' at ${op.scale}", op.scale >= PanelLayout.MIN_TEXT_SCALE)
            }
            is Op.Rect -> inside(op.box, "box")
            is Op.Picture -> inside(op.box, "picture")
            is Op.Page -> inside(op.box, "html")
            is Op.Lyrics -> inside(op.box, "lyrics")
            is Op.Line -> inside(Box(minOf(op.x1, op.x2), minOf(op.y1, op.y2), maxOf(op.x1, op.x2), maxOf(op.y1, op.y2)), "line")
            is Op.Dot -> inside(Box(op.x - op.radius, op.y - op.radius, op.x + op.radius, op.y + op.radius), "dot")
            is Op.Poly -> op.points.forEach { (x, y) -> inside(Box(x, y, x, y), "chart line") }
        }
        val buttons = laid.hits.map { it.box }
        for (b in buttons) {
            inside(b, "button")
            assertTrue("$where: button big enough for a finger, $b", b.height >= 56f && b.width >= 96f)
        }
        val firstButton = buttons.minOfOrNull { it.t } ?: return
        // nothing else reaches into the buttons' strip: only their own boxes and labels
        for (op in laid.ops) {
            val bottom = when (op) {
                is Op.Text -> if (buttons.any { it.contains(op.x + 1f, op.baseline - 1f) }) continue else op.baseline + FixedPitch.size(op.font) * op.scale * 0.3f
                is Op.Rect -> if (op.box in buttons) continue else op.box.b
                is Op.Picture -> op.box.b
                is Op.Page -> op.box.b
                else -> continue
            }
            assertTrue("$where: content at $bottom runs into the buttons at $firstButton", bottom <= firstButton + 0.5f)
        }
    }

    private val buyNow = Block.Actions(listOf(Action("Buy now", "buy the Anker 737")))
    private val bigProduct = Block.Product(
        "photo", null, "Anker 737 Power Bank (PowerCore 24K) with a very long name", "24,000 mAh · 140 W", "$89.99",
        listOf("Rating" to "4.7 of 5, 12,408 reviews", "Ships" to "Tomorrow, free with Prime", "Weight" to "630 g"), "Lowest price in 30 days",
    )

    @Test
    fun `a product with a Buy now button fits, button whole and tappable, full screen and in the dashboard card`() {
        for ((where, visible) in carScreens) {
            val f = onScreen(visible, sized(1200, 800), bigProduct, buyNow)
            assertFits(where, f)
            val button = f.laid.hits.single()
            assertEquals("buy the Anker 737", button.say)
            assertTrue("$where: at the bottom", button.box.b >= f.viewport.height - 1f)
            val words = text(f.laid).map { it.text }
            assertTrue("$where: the price is there", words.contains("$89.99"))
            assertTrue("$where: the button's label is there, on one line", words.contains("Buy now"))
            // the note and details had to go, so the panel says so
            assertTrue("$where: says what was left off", f.laid.cut && words.contains(PanelLayout.MORE_WHEN_PARKED))
            assertFalse("$where: the note went", words.contains("Lowest"))
            assertEquals("$where: no smaller text needed", 1f, f.laid.scale, 0f)
        }
    }

    @Test
    fun `a squeezed product shrinks its picture first, at its shape, before touching the text`() {
        val f = onScreen(carScreens.getValue("full screen"), sized(1200, 800), bigProduct, buyNow)
        val pic = f.laid.ops.filterIsInstance<Op.Picture>().single()
        assertEquals("keeps its shape", 1.5f, pic.box.width / pic.box.height, 0.01f)
        val unsqueezed = PanelLayout(FixedPitch, 1f, sized(1200, 800)).layout(Panel("p", "", listOf(bigProduct), 0, 0), f.viewport.width)
        val before = unsqueezed.ops.filterIsInstance<Op.Picture>().single()
        assertTrue("smaller than it would be with room to spare", pic.box.height <= before.box.height)
    }

    @Test
    fun `a product with long details fits, cut short with ellipses`() {
        val long = bigProduct.copy(
            title = "An extremely long product title that goes on and on about every single feature it has, and then some more besides",
            subtitle = "word ".repeat(40),
            details = listOf("Description" to "word ".repeat(80), "Warranty" to "two years ".repeat(20)),
            note = "note ".repeat(50),
        )
        for ((where, visible) in carScreens) {
            val f = onScreen(visible, sized(1200, 800), long, buyNow)
            assertFits(where, f)
            assertTrue("$where: cut with ellipses", text(f.laid).count { it.text.endsWith("…") } >= 2)
            assertTrue("$where: the price is kept", text(f.laid).any { it.text == "$89.99" })
        }
    }

    @Test
    fun `a product with many details fits, keeping the first ones and dropping from the end`() {
        val many = bigProduct.copy(details = (1..12).map { "Key$it" to "value number $it, with a few more words" })
        for ((where, visible) in carScreens) {
            val f = onScreen(visible, sized(1200, 800), many, buyNow)
            assertFits(where, f)
            val words = text(f.laid).map { it.text }
            assertTrue("$where: the price is kept", words.contains("$89.99"))
            assertFalse("$where: not all twelve fit", words.contains("Key12"))
            val shown = (1..12).filter { "Key$it" in words }
            assertEquals("$where: the first ones, in order", (1..shown.size).toList(), shown)
            assertTrue("$where: says details were left off", words.contains(PanelLayout.MORE_WHEN_PARKED))
        }
        // with more room, some of them: the first five, and the line
        val roomy = PanelLayout(FixedPitch, 1f, sized(1200, 800)).fitted(panel(many, buyNow), 460f, 400f)
        val words = text(roomy).map { it.text }
        assertEquals((1..5).toList(), (1..12).filter { "Key$it" in words })
        assertTrue(roomy.cut && words.contains(PanelLayout.MORE_WHEN_PARKED))
    }

    @Test
    fun `a product with a very tall picture fits, the picture narrowed to its shape`() {
        for ((where, visible) in carScreens) {
            val f = onScreen(visible, sized(100, 1000), bigProduct, buyNow)
            assertFits(where, f)
            val pic = f.laid.ops.filterIsInstance<Op.Picture>().single()
            assertEquals("$where: keeps its shape", 0.1f, pic.box.width / pic.box.height, 0.01f)
        }
        // a lone image block, tall, with a button: the same
        for ((where, visible) in carScreens) {
            val f = onScreen(visible, sized(100, 1000), Block.Image("photo", "A tall one"), buyNow)
            assertFits(where, f)
            val pic = f.laid.ops.filterIsInstance<Op.Picture>().single()
            assertEquals("$where: keeps its shape", 0.1f, pic.box.width / pic.box.height, 0.01f)
        }
    }

    @Test
    fun `long lists, tables, text and messages fit too, with a line saying there's more`() {
        val panels: Map<String, Array<Block>> = mapOf(
            "list" to arrayOf<Block>(Block.Bullets((1..40).map { "Item $it, which has a fair few words in it" }, true)),
            "table" to arrayOf<Block>(Block.Table(listOf("Station", "Price", "Distance"), (1..30).map { listOf("Station $it", "1.$it", "$it mi, past the bridge on the left") })),
            "text" to arrayOf<Block>(Block.Heading("A heading")) + Array<Block>(20) { Block.Text("word ".repeat(60)) },
            "messages" to Array<Block>(6) { Block.Message(Direction.INCOMING, "Ava", "Signal", "3:04 PM", "line\n".repeat(12)) },
            "everything" to arrayOf<Block>(
                Block.Callout(Tone.WARN, "Roadworks", "word ".repeat(100)), Block.Stats(listOf(Stat("ETA", "12 min", "hint", null), Stat("Fuel", "41%", null, null))),
                Block.Kv((1..10).map { "k$it" to "v$it" }), Block.Steps((1..8).map { Step("Step $it", "detail $it", StepStatus.ACTIVE) }),
                Block.Chart(true, "Chart", listOf("a", "b"), listOf(Series("s", listOf(1.0, 2.0))), null), Block.Progress("p", 5.0, 10.0, null),
                Block.Code("line\n".repeat(30), "kotlin"), Block.TaskCard("t", "T", "running", "PC"), Block.Html("<p>x</p>", 400),
                Block.Image("photo", "alt"), bigProduct,
            ),
        )
        for ((kind, blocks) in panels) for ((where, visible) in carScreens) for (withButtons in listOf(false, true)) {
            val all: Array<Block> = if (withButtons) blocks + Block.Actions(listOf(Action("Send it", "yes"), Action("Read it again", "again"), Action("Cancel", "no"))) else blocks
            val f = onScreen(visible, sized(1200, 800), *all)
            assertFits("$kind, $where, buttons $withButtons", f)
            assertTrue("$kind, $where: says it was cut", f.laid.cut && text(f.laid).any { it.text == PanelLayout.MORE_WHEN_PARKED })
            if (withButtons) assertEquals("$kind, $where: every button", 3, f.laid.hits.size)
        }
    }

    @Test
    fun `three buttons with long labels share one row, whole, on both screens`() {
        val three = Block.Actions((1..3).map { Action("A very long label for choice number $it, longer than any button", "choice $it") })
        for ((where, visible) in carScreens) {
            val f = onScreen(visible, sized(1200, 800), bigProduct, three)
            assertFits(where, f)
            assertEquals("$where: all three", (1..3).map { "choice $it" }, f.laid.hits.map { it.say })
            assertEquals("$where: one row", 1, f.laid.hits.map { it.box.t }.distinct().size)
            assertEquals("$where: equal widths", 1, f.laid.hits.map { Math.round(it.box.width) }.distinct().size)
            assertTrue("$where: labels cut short", text(f.laid).count { it.text.endsWith("…") } >= 3)
        }
    }

    @Test
    fun `more than three buttons, as an older HQ might send, shows the first three and a line counting the rest`() {
        val five = Block.Actions((1..5).map { Action("A long label for option $it", "option $it") })
        for ((where, visible) in carScreens) for (withContent in listOf(false, true)) {
            val blocks = if (withContent) arrayOf(bigProduct, five) else arrayOf<Block>(five)
            val f = onScreen(visible, sized(1200, 800), *blocks)
            assertFits("$where, content $withContent", f)
            assertEquals("$where: the first three", listOf("option 1", "option 2", "option 3"), f.laid.hits.map { it.say })
            // with content, the product's details went too, so the line says that as well
            val line = if (withContent) "2 more buttons and more on the phone when parked" else "2 more buttons on the phone when parked"
            assertTrue("$where: says two more", text(f.laid).any { it.text == line })
        }
    }

    @Test
    fun `a narrow viewport puts buttons on more rows, never under the minimum size, their room kept first`() {
        for (w in listOf(200f, 330f, 460f)) {
            val laid = PanelLayout(FixedPitch, 1f).fitted(panel(Block.Text("word ".repeat(400)), Block.Actions((1..3).map { Action("Go $it", "go $it") })), w, 270f)
            assertEquals(3, laid.hits.size)
            for (h in laid.hits) assertTrue("$w: ${h.box}", h.box.width >= PanelLayout.MIN_BUTTON_WIDTH && h.box.height >= PanelLayout.MIN_BUTTON_HEIGHT && h.box.l >= 0f && h.box.r <= w + 0.5f && h.box.b <= 270.5f)
            val firstButton = laid.hits.minOf { it.box.t }
            for (op in text(laid).filter { it.font != Font.BOLD || it.text.startsWith("word") }) assertTrue("$w: '${op.text}' runs into the buttons", op.baseline < firstButton)
        }
    }

    @Test
    fun `a screen too small for every button keeps them full size, shows those that fit and counts the rest`() {
        val three = Block.Actions((1..3).map { Action("Go $it", "go $it") })
        // 200 wide puts them one to a row, 56 high and 10 apart: 150 holds two rows, 40 holds none
        for ((h, shown) in listOf(150f to 2, 40f to 0)) {
            val laid = PanelLayout(FixedPitch, 1f).fitted(panel(Block.Text("word ".repeat(50)), three), 200f, h)
            assertEquals("$h: the first that fit", (1..shown).map { "go $it" }, laid.hits.map { it.say })
            for (hit in laid.hits) {
                assertTrue("$h: ${hit.box} full size", hit.box.width >= PanelLayout.MIN_BUTTON_WIDTH && hit.box.height >= PanelLayout.MIN_BUTTON_HEIGHT)
                assertTrue("$h: ${hit.box} inside 200x$h", hit.box.l >= 0f && hit.box.t >= 0f && hit.box.r <= 200.5f && hit.box.b <= h + 0.5f)
            }
            for (op in laid.ops.filterIsInstance<Op.Rect>()) assertTrue("$h: ${op.box}", op.box.t >= 0f && op.box.b <= h + 0.5f)
            assertTrue("$h: counts the rest", laid.cut && text(laid).any { it.text.startsWith("${3 - shown} more button") })
        }
    }

    @Test
    fun `the button keeps its room before the content, the gap or the line, even on a very short screen`() {
        // 64 high holds the 56-high button and nothing else: the content goes, the button stays, and with no room for
        // the line among the content, it goes back to the frame to show in the title's place, so it isn't silent
        val tight = PanelLayout(FixedPitch, 1f, sized(1200, 800)).fitted(panel(bigProduct, buyNow), 460f, 64f)
        val button = tight.hits.single()
        assertEquals("buy the Anker 737", button.say)
        assertTrue("whole and full size: ${button.box}", button.box.t >= 0f && button.box.b <= 64.5f && button.box.height >= PanelLayout.MIN_BUTTON_HEIGHT && button.box.width >= PanelLayout.MIN_BUTTON_WIDTH)
        assertEquals("only the button's label", listOf("Buy now"), text(tight).map { it.text })
        assertTrue(tight.ops.none { it is Op.Picture })
        assertTrue(tight.cut)
        assertEquals("the line, for the title's place", PanelLayout.MORE_WHEN_PARKED, tight.note)
        // 100 high leaves room for the line above it, saying what went
        val short = PanelLayout(FixedPitch, 1f, sized(1200, 800)).fitted(panel(bigProduct, buyNow), 460f, 100f)
        assertEquals(1, short.hits.size)
        val line = text(short).single { it.text == PanelLayout.MORE_WHEN_PARKED }
        assertTrue("above the button", line.baseline < short.hits.single().box.t)
        assertTrue("on screen", line.baseline - FixedPitch.size(line.font) >= 0f)
        assertTrue("said among the content, so not in the title", short.note == null)
    }

    /** No two pieces of text on one line overlap, so no table cell spills into the next. */
    private fun assertNoOverlap(what: String, laid: Laid) {
        for ((baseline, line) in text(laid).groupBy { it.baseline }) {
            val sorted = line.sortedBy { it.x }
            sorted.zipWithNext { a, b -> assertTrue("$what: '${a.text}' runs into '${b.text}' at $baseline", a.x + FixedPitch.width(a.text, a.font) * a.scale <= b.x + 0.5f) }
        }
    }

    @Test
    fun `a table's columns keep a minimum width, the long one is cut short, and too many show the first and say so`() {
        fun table(cols: Int) = Block.Table((1..cols).map { "C$it" }, List(3) { listOf("word ".repeat(40)) + (2..cols).map { "1.2" } })
        for (w in listOf(460f, 417f)) {
            // twelve can't all have their minimum: the first ones, and a line counting the rest
            val many = layout.layout(panel(table(12)), w)
            assertNoOverlap("12 at $w", many)
            for (op in text(many)) assertTrue("${op.text} at $w", op.x >= 0f && op.x + FixedPitch.width(op.text, op.font) <= w + 0.5f)
            val note = text(many).single { it.text.endsWith("more columns on the phone when parked") }
            val shown = 12 - note.text.substringBefore(" ").toInt()
            assertTrue("$w: some columns shown, not all", shown in 1..11)
            assertTrue("$w: the first ones", text(many).any { it.text == "C1" } && text(many).none { it.text == "C12" })
            assertTrue("$w: the long cell is cut short", text(many).any { it.text.endsWith("…") })
            // six fit at their minimum: all of them, no line
            val six = layout.layout(panel(table(6)), w)
            assertNoOverlap("6 at $w", six)
            assertTrue((1..6).all { c -> text(six).any { it.text == "C$c" } })
            assertTrue(text(six).none { it.text.contains("more columns") })
        }
        for ((where, visible) in carScreens) assertFits(where, onScreen(visible, NoMedia, table(12), buyNow))
    }

    @Test
    fun `a long button label is cut short, and the button stays inside the screen`() {
        val long = Block.Actions(listOf(Action("Buy the extremely long named product right now please, ".repeat(6), "buy")))
        for ((where, visible) in carScreens) {
            val f = onScreen(visible, NoMedia, bigProduct, long)
            assertFits(where, f)
            assertEquals(1, f.laid.hits.size)
            assertTrue(where, text(f.laid).any { it.text.startsWith("Buy the") && it.text.endsWith("…") })
        }
    }

    @Test
    fun `html is cropped only after the text beside it has been trimmed`() {
        val html = object : Media {
            override fun htmlHeight(html: String, width: Float) = 150f
        }
        for ((where, visible) in carScreens) {
            val f = onScreen(visible, html, Block.Html("<p>x</p>", null), Block.Text("word ".repeat(600)), buyNow)
            assertFits(where, f)
            val page = f.laid.ops.filterIsInstance<Op.Page>().single()
            assertTrue("$where: shown at a readable size, not cropped", page.box.height >= 150f * PanelLayout.MIN_TEXT_SCALE - 0.5f)
            assertTrue("$where: the text was cut short instead", text(f.laid).any { it.text == "…" })
            assertTrue("$where: nothing left off", text(f.laid).none { it.text == PanelLayout.MORE_WHEN_PARKED })
        }
    }

    @Test
    fun `tall html is shown at no less than the readable floor, cropped, with a line saying there's more`() {
        val tall = object : Media {
            override fun htmlHeight(html: String, width: Float) = 3000f
        }
        for ((where, visible) in carScreens) {
            val f = onScreen(visible, tall, Block.Html("<p>long</p>", null), buyNow)
            assertFits(where, f)
            val page = f.laid.ops.filterIsInstance<Op.Page>().single()
            assertTrue("$where: shorter than the floor would allow, so it's cropped", page.box.height < 3000f * PanelLayout.MIN_TEXT_SCALE)
            val marker = text(f.laid).single { it.text == PanelLayout.MORE_WHEN_PARKED }
            assertTrue("$where: the line is under the html", marker.baseline > page.box.b)
        }
        // with room for it at the floor, it's shrunk to fit and says nothing
        val shortish = object : Media {
            override fun htmlHeight(html: String, width: Float) = 180f
        }
        // the 170 cap is within the floor of 180
        val laid = PanelLayout(FixedPitch, 1f, shortish).fitted(panel(Block.Html("<p>x</p>", null)), 400f, 175f)
        assertFalse(laid.cut)
        assertTrue(text(laid).none { it.text == PanelLayout.MORE_WHEN_PARKED })
    }

    @Test
    fun `a chart label or unit wider than the plot is cut short, never thrown`() {
        val wide = "an extremely long chart label ".repeat(10)
        val chart = Block.Chart(true, "t", listOf(wide, "b"), listOf(Series(wide, listOf(1.0, 2.0)), Series("s", listOf(2.0, 3.0))), "units ".repeat(30))
        for (w in listOf(400f, 120f, 40f)) {
            val laid = layout.layout(panel(chart), w)
            for (op in text(laid)) assertTrue("${op.text} at width $w", op.x >= -0.5f && op.x + FixedPitch.width(op.text, op.font) <= w + 0.5f)
        }
        for ((where, visible) in carScreens) assertFits(where, onScreen(visible, NoMedia, chart, buyNow))
    }

    @Test
    fun `a block that can't be laid out says so and the rest goes on`() {
        // an empty key-value block has no widest key
        val laid = layout.layout(panel(Block.Kv(emptyList()), Block.Text("after")), 400f)
        assertTrue(text(laid).any { it.text == "after" })
    }

    @Test
    fun `one long paragraph is cut short with an ellipsis rather than left off`() {
        for ((where, visible) in carScreens) {
            val f = onScreen(visible, NoMedia, Block.Text("word ".repeat(600)), buyNow)
            assertFits(where, f)
            assertFalse(where, f.laid.cut)
            assertTrue(where, text(f.laid).any { it.text == "…" })
        }
    }

    @Test
    fun `a panel that fits is drawn exactly as laid out, untouched`() {
        val f = onScreen(carScreens.getValue("full screen"), NoMedia, Block.Text("Short and sweet"), buyNow)
        assertFits("full screen", f)
        assertFalse(f.laid.cut)
        assertTrue(text(f.laid).none { it.text == PanelLayout.MORE_WHEN_PARKED })
    }

    @Test
    fun `a draft says it isn't sent`() {
        val laid = layout.layout(panel(Block.Message(Direction.DRAFT, "Ava", "SMS", null, "On my way")), 400f)
        val words = text(laid).map { it.text }
        assertTrue(words.contains("NOT SENT"))
        assertTrue(laid.ops.filterIsInstance<Op.Rect>().any { it.dashed })
    }
}
