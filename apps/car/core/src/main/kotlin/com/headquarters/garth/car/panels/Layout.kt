package com.headquarters.garth.car.panels

import kotlin.math.ceil
import kotlin.math.floor
import kotlin.math.log10
import kotlin.math.max
import kotlin.math.min
import kotlin.math.pow

/** The type styles of a panel, sized by the app. HQ's look: a display face for headings, a monospace one for code. */
enum class Font {
    BODY, BOLD, MONO, HEADING, TITLE, SMALL, SMALL_BOLD, STAT,

    /** Karaoke's current line, and the lines around it. */
    LYRIC, LYRIC_SIDE,
}

/** HQ's palette (apps/web/src/styles.css), by role; the app turns each into a colour. */
enum class Ink {
    TEXT, MUTED, CYAN, TEAL, AMBER, RED, VIOLET, LINE, LINE_STRONG, GLASS, CODE, BUTTON,
    CYAN_SOFT, TEAL_SOFT, AMBER_SOFT, RED_SOFT, VIOLET_SOFT,
}

/** How wide text is, by the app's own fonts; tests use a fixed-pitch stand-in. */
interface Measure {
    fun width(text: String, font: Font): Float
    fun lineHeight(font: Font): Float

    /** From a line's top to its baseline. */
    fun ascent(font: Font): Float
}

data class Box(val l: Float, val t: Float, val r: Float, val b: Float) {
    val width get() = r - l
    val height get() = b - t
    fun contains(x: Float, y: Float) = x >= l && x < r && y >= t && y < b
    fun inset(d: Float) = Box(l + d, t + d, r - d, b - d)
    fun offset(dx: Float, dy: Float) = Box(l + dx, t + dy, r + dx, b + dy)
}

/** Something to draw, in the panel's own coordinates: y from the top of its content. */
sealed interface Op {
    /** [scale]: the text's size against its font's own, below 1 only when a panel had to shrink its text to fit. */
    data class Text(val x: Float, val baseline: Float, val text: String, val font: Font, val ink: Ink, val scale: Float = 1f) : Op
    data class Rect(val box: Box, val fill: Ink?, val stroke: Ink? = null, val radius: Float = 0f, val dashed: Boolean = false, val strokeWidth: Float = 1.5f) : Op
    data class Line(val x1: Float, val y1: Float, val x2: Float, val y2: Float, val ink: Ink, val width: Float) : Op
    data class Poly(val points: List<Pair<Float, Float>>, val ink: Ink, val width: Float) : Op
    data class Dot(val x: Float, val y: Float, val radius: Float, val ink: Ink, val filled: Boolean = true) : Op
    data class Picture(val box: Box, val source: String) : Op

    /** An html block: its rendering, drawn to fit the box, or its first lines as text if it couldn't be rendered. */
    data class Page(val box: Box, val html: String) : Op

    /** Karaoke's lyrics: the painter draws them into the box at each frame, by the clock ([LyricsView]). */
    data class Lyrics(val box: Box, val block: Block.Lyrics) : Op
}

/** A button: tapped, its words go to G.A.R.T.H. as the operator's. */
data class Hit(val box: Box, val say: String)

/**
 * [cut]: something was left off, and the panel says so. [scale]: its text's. [note]: the line saying what was left off,
 * when there was no room for it among the content: the frame shows it in the title's place, so it's never silent.
 */
data class Laid(val height: Float, val ops: List<Op>, val hits: List<Hit>, val cut: Boolean = false, val scale: Float = 1f, val note: String? = null)

/**
 * How hard a panel is squeezed to fit the screen, loosest first: a cap on the height of pictures, charts and html, in
 * units; a cap on any paragraph's lines; a product's shorter title, subtitle and details; its note; how many of its
 * details; and the text's size.
 */
data class Fit(
    val imageCap: Float? = null,
    val lines: Int = Int.MAX_VALUE,
    val productTrim: Boolean = false,
    val note: Boolean = true,
    val details: Int = Int.MAX_VALUE,
    val scale: Float = 1f,
    /** Html taller than it reads at [PanelLayout.MIN_TEXT_SCALE] shows its top, cropped, with a line saying there's more. */
    val cropHtml: Boolean = false,
)

/** [m] with every size times [s], for text drawn smaller. */
private class Scaled(private val m: Measure, private val s: Float) : Measure {
    override fun width(text: String, font: Font) = m.width(text, font) * s
    override fun lineHeight(font: Font) = m.lineHeight(font) * s
    override fun ascent(font: Font) = m.ascent(font) * s
}

/** A text run in one style. */
data class Span(val text: String, val font: Font)

/** What the app knows of images and html so far: a picture's size once fetched, an html block's height once rendered. */
interface Media {
    fun imageSize(source: String): Pair<Int, Int>? = null
    fun htmlHeight(html: String, width: Float): Float? = null
}

object NoMedia : Media

/**
 * Lays a panel out. [layout] takes a width and as much height as it needs: long text wraps, a word too long for the line
 * breaks where it must, a table's columns share the width and their cells wrap, and a message keeps its spaces and
 * newlines. [fitted] is what the car draws: the panel inside a width and a height, never more, since scrolling while
 * driving is dangerous. [fit] says how hard to squeeze; at its defaults nothing is held back.
 */
class PanelLayout(private val base: Measure, private val unit: Float, private val media: Media = NoMedia, private val fit: Fit = Fit()) {
    private val m: Measure = if (fit.scale == 1f) base else Scaled(base, fit.scale)
    private val gap = 14f * unit
    private val pad = 12f * unit
    private val radius = 8f * unit

    fun layout(panel: Panel, width: Float): Laid {
        val out = Out()
        var y = 0f
        panel.blocks.forEachIndexed { i, b ->
            if (i > 0) y += gap
            y = block(b, 0f, y, width, out)
        }
        return Laid(y, out.ops, out.hits, scale = fit.scale)
    }

    /**
     * The panel within [width] by [height], with nothing to scroll. Buttons come first: every action block's buttons go
     * together along the bottom at full size, so they are always whole and big enough to tap. The rest gets what's left
     * and is squeezed until it fits: pictures smaller first, at their own shape; then fewer lines to a paragraph, ending
     * in an ellipsis, and a product's shorter title and details; then a product's note, then its details from the last;
     * and only then smaller text, down to [MIN_TEXT_SCALE]. If even that doesn't fit, what's past the bottom is left off
     * and a line says there's more to see parked.
     *
     * Buttons: at most [CAR_MAX_BUTTONS], which HQ also enforces for the car (garth-tools.ts). They are always full size,
     * at least [MIN_BUTTON_WIDTH] by [MIN_BUTTON_HEIGHT], sharing a row's width equally and wrapping onto more rows on a
     * narrow screen, each label one line cut short with an ellipsis; their rows are set aside before anything else. The
     * rest of the panel gives way to them. Only if the screen itself can't hold their rows are fewer shown, from the first.
     *
     * Whatever is left off, at any step (buttons past the cap, a product's note or details, content past the bottom),
     * a line just above the buttons, or at the bottom, says so. Html cropped and table columns left off say so in place.
     */
    fun fitted(panel: Panel, width: Float, height: Float): Laid {
        // karaoke's panel is its lyrics alone, given the whole viewport: LyricsView fits them to it at each frame
        panel.blocks.firstNotNullOfOrNull { it as? Block.Lyrics }?.let { return Laid(height, listOf(Op.Lyrics(Box(0f, 0f, width, height), it)), emptyList()) }
        val buttons = panel.blocks.filterIsInstance<Block.Actions>().flatMap { it.items }
        val rest = panel.copy(blocks = panel.blocks.filter { it !is Block.Actions })
        val ops = ArrayList<Op>()
        val hits = ArrayList<Hit>()
        val markerH = markerHeight()
        var room = height
        var buttonsLeft = 0
        if (buttons.isNotEmpty()) {
            val spacing = 10f * unit
            val perRow = min(CAR_MAX_BUTTONS, ((width + spacing) / (MIN_BUTTON_WIDTH * unit + spacing)).toInt())
            // Driving safety: never more than CAR_MAX_BUTTONS on the car, never one under the tap-target minimum.
            var count = if (perRow < 1) 0 else min(buttons.size, CAR_MAX_BUTTONS)
            // the buttons' rows come first: content, the gap and the line saying what's left off get only what's over
            while (count > 0 && carButtonsHeight(count, perRow) > height) count--
            buttonsLeft = buttons.size - count
            if (count > 0) {
                val strip = Out()
                val stripH = carButtons(buttons.take(count), min(perRow, count), width, strip)
                val top = height - stripH
                strip.ops.mapTo(ops) { shift(it, top) }
                strip.hits.mapTo(hits) { Hit(it.box.offset(0f, top), it.say) }
                // too tight for the gap as well as the line: the line goes straight above the buttons
                room = if (rest.blocks.isNotEmpty() && top - gap >= markerH) top - gap else top
            }
        }
        val used = if (buttons.isEmpty()) null else height
        if (rest.blocks.isEmpty()) {
            if (buttonsLeft == 0) return Laid(used ?: 0f, ops, hits)
            val say = leftOff(buttonsLeft, false, width)
            if (room < markerH) return Laid(height, ops, hits, cut = true, note = say)
            ops += marker(room - markerH, say)
            return Laid(height, ops, hits, cut = true)
        }
        val products = rest.blocks.filterIsInstance<Block.Product>()
        val details = products.maxOfOrNull { it.details.size } ?: 0
        // a squeeze that leaves out a product's note or details, rather than only shortening it
        fun omits(f: Fit) = products.any { (!f.note && it.note != null) || it.details.size > f.details }
        var last: Laid? = null
        for (f in levels(details)) {
            val laid = PanelLayout(base, unit, media, f).layout(rest, width)
            last = laid
            val omitted = omits(f)
            val say = omitted || buttonsLeft > 0
            if (laid.height <= room - (if (say) markerH else 0f) + 0.5f) {
                val all = ArrayList(laid.ops)
                if (say) all += marker(room - markerH, leftOff(buttonsLeft, omitted, width))
                return Laid(used ?: if (say) room else laid.height, all + ops, laid.hits + hits, cut = say, scale = f.scale)
            }
        }
        val cut = cut(last!!, room, leftOff(buttonsLeft, true, width))
        return Laid(used ?: max(0f, room), cut.ops + ops, cut.hits + hits, cut = true, scale = cut.scale, note = cut.note)
    }

    /**
     * How tall the car's buttons will be on a panel [width] wide, before anything else: what the frame keeps for them
     * when it decides how many lines the title may take.
     */
    fun buttonsHeight(panel: Panel, width: Float): Float {
        val n = panel.blocks.filterIsInstance<Block.Actions>().sumOf { it.items.size }
        val spacing = 10f * unit
        val perRow = min(CAR_MAX_BUTTONS, ((width + spacing) / (MIN_BUTTON_WIDTH * unit + spacing)).toInt())
        if (n == 0 || perRow < 1) return 0f
        return carButtonsHeight(min(n, CAR_MAX_BUTTONS), perRow)
    }

    /** What the line says: how many buttons were left off, if any, and whether anything else was. */
    private fun leftOff(buttons: Int, more: Boolean, width: Float): String {
        val b = if (buttons == 1) "1 more button" else "$buttons more buttons"
        val words = when {
            buttons > 0 && more -> "$b and more on the phone when parked"
            buttons > 0 -> "$b on the phone when parked"
            else -> MORE_WHEN_PARKED
        }
        return oneLine(words, Font.SMALL_BOLD, width)
    }

    /** Each squeeze to try, in order: see [fitted]. */
    private fun levels(details: Int): List<Fit> = buildList {
        for (cap in IMAGE_CAPS) add(Fit(imageCap = cap))
        val tight = Fit(imageCap = IMAGE_CAPS.last(), productTrim = true)
        for (n in LINE_CAPS) add(tight.copy(lines = n))
        val trimmed = tight.copy(lines = LINE_CAPS.last(), note = false)
        add(trimmed)
        for (d in details - 1 downTo 0) add(trimmed.copy(details = d))
        for (s in TEXT_SCALES) add(trimmed.copy(details = 0, scale = s))
        // only once everything else is as small as it goes: tall html shows its top, then content is left off (cut)
        add(trimmed.copy(details = 0, scale = MIN_TEXT_SCALE, cropHtml = true))
    }

    /** The line that says something was left off: its height, and the line itself with its top at [top]. */
    private fun markerHeight() = base.lineHeight(Font.SMALL_BOLD) + 6f * unit
    private fun marker(top: Float, text: String = MORE_WHEN_PARKED) =
        Op.Text(0f, top + 6f * unit + base.ascent(Font.SMALL_BOLD), text, Font.SMALL_BOLD, Ink.AMBER)

    private fun carButtonHeight() = max(m.lineHeight(Font.BOLD) + pad * 2, MIN_BUTTON_HEIGHT * unit)

    /** How tall [n] car buttons are, [perRow] to a row. */
    private fun carButtonsHeight(n: Int, perRow: Int): Float {
        val rows = (n + perRow - 1) / perRow
        return rows * carButtonHeight() + (rows - 1) * 10f * unit
    }

    /**
     * The car's buttons from the top of [out], [perRow] to a row, sharing its width equally: [perRow] is what fits at
     * [MIN_BUTTON_WIDTH], so none is narrower, and each is [MIN_BUTTON_HEIGHT] high at least, its label on one line.
     * Returns their height.
     */
    private fun carButtons(items: List<Action>, perRow: Int, w: Float, out: Out): Float {
        if (items.isEmpty()) return 0f
        val spacing = 10f * unit
        val bw = (w - spacing * (perRow - 1)) / perRow
        val bh = carButtonHeight()
        val rows = (items.size + perRow - 1) / perRow
        items.forEachIndexed { i, a ->
            val bx = (i % perRow) * (bw + spacing)
            val by = (i / perRow) * (bh + spacing)
            val box = Box(bx, by, bx + bw, by + bh)
            out.ops += Op.Rect(box, Ink.CYAN_SOFT, Ink.CYAN, radius)
            val label = oneLine(a.label, Font.BOLD, bw - pad * 2)
            val lw = m.width(label, Font.BOLD)
            out.ops += text(bx + (bw - lw) / 2, by + (bh - m.lineHeight(Font.BOLD)) / 2 + m.ascent(Font.BOLD), label, Font.BOLD, Ink.CYAN)
            out.hits += Hit(box, a.say)
        }
        return rows * bh + (rows - 1) * spacing
    }

    /** The smallest layout kept to [room]: anything reaching past the line that says there's more is left off. */
    private fun cut(laid: Laid, room: Float, say: String = MORE_WHEN_PARKED): Laid {
        val scaled = if (laid.scale == 1f) base else Scaled(base, laid.scale)
        val limit = room - markerHeight()
        // no room even for the line: nothing clipped, and the line goes back to the frame to show in the title's place
        if (limit < 0f) return Laid(max(0f, room), emptyList(), emptyList(), cut = true, scale = laid.scale, note = say)
        val ops = ArrayList<Op>()
        for (op in laid.ops) {
            when (op) {
                is Op.Text -> if (op.baseline - scaled.ascent(op.font) + scaled.lineHeight(op.font) <= limit) ops += op
                // a box cut to a sliver would be a stray line: only one with some height left is kept
                is Op.Rect -> if (min(op.box.b, limit) - op.box.t >= min(op.box.height, 12f * unit)) ops += op.copy(box = op.box.copy(b = min(op.box.b, limit)))
                is Op.Line -> if (max(op.y1, op.y2) <= limit) ops += op
                is Op.Poly -> if (op.points.all { it.second <= limit }) ops += op
                is Op.Dot -> if (op.y + op.radius <= limit) ops += op
                is Op.Picture -> if (op.box.b <= limit) ops += op
                is Op.Page -> if (op.box.t + 40f * unit < limit) ops += op.copy(box = op.box.copy(b = min(op.box.b, limit)))
                is Op.Lyrics -> if (op.box.t < limit) ops += op.copy(box = op.box.copy(b = min(op.box.b, limit)))
            }
        }
        ops += marker(limit, say)
        return Laid(room, ops, laid.hits.filter { it.box.b <= limit }, cut = true, scale = laid.scale)
    }

    private fun shift(op: Op, dy: Float): Op = when (op) {
        is Op.Text -> op.copy(baseline = op.baseline + dy)
        is Op.Rect -> op.copy(box = op.box.offset(0f, dy))
        is Op.Line -> op.copy(y1 = op.y1 + dy, y2 = op.y2 + dy)
        is Op.Poly -> op.copy(points = op.points.map { it.first to it.second + dy })
        is Op.Dot -> op.copy(y = op.y + dy)
        is Op.Picture -> op.copy(box = op.box.offset(0f, dy))
        is Op.Page -> op.copy(box = op.box.offset(0f, dy))
        is Op.Lyrics -> op.copy(box = op.box.offset(0f, dy))
    }

    private class Out {
        val ops = ArrayList<Op>()
        val hits = ArrayList<Hit>()
    }

    /**
     * Draws one block from [top]; returns where it ends. Layout never throws: a block that fails to lay out, whatever
     * its data, leaves nothing half-drawn and says so in a line, and the rest of the panel goes on.
     */
    private fun block(b: Block, x: Float, top: Float, w: Float, out: Out): Float {
        val ops = out.ops.size
        val hits = out.hits.size
        return try {
            blockOrThrow(b, x, top, w, out)
        } catch (e: RuntimeException) {
            while (out.ops.size > ops) out.ops.removeAt(out.ops.size - 1)
            while (out.hits.size > hits) out.hits.removeAt(out.hits.size - 1)
            paragraph(listOf(Span("A block this app couldn't draw", Font.SMALL)), x, top, w, Ink.MUTED, out)
        }
    }

    private fun blockOrThrow(b: Block, x: Float, top: Float, w: Float, out: Out): Float = when (b) {
        is Block.Heading -> paragraph(listOf(Span(b.text, Font.HEADING)), x, top, w, Ink.TEXT, out)
        is Block.Text -> paragraph(rich(b.text), x, top, w, Ink.TEXT, out)
        is Block.Callout -> callout(b, x, top, w, out)
        is Block.Stats -> stats(b, x, top, w, out)
        is Block.Kv -> kv(b, x, top, w, out)
        is Block.Bullets -> bullets(b, x, top, w, out)
        is Block.Steps -> steps(b, x, top, w, out)
        is Block.Table -> table(b, x, top, w, out)
        is Block.Chart -> chart(b, x, top, w, out)
        is Block.Progress -> progress(b, x, top, w, out)
        is Block.Code -> code(b, x, top, w, out)
        is Block.TaskCard -> task(b, x, top, w, out)
        is Block.Actions -> actions(b, x, top, w, out)
        is Block.Html -> html(b, x, top, w, out)
        is Block.Message -> message(b, x, top, w, out)
        is Block.Image -> image(b, x, top, w, out)
        is Block.Product -> product(b, x, top, w, out)
        // laid out at its own size only when not fitted to the car's screen ([fitted] gives it the viewport)
        is Block.Lyrics -> {
            val h = m.lineHeight(Font.LYRIC) * 3 + 40f * unit
            out.ops += Op.Lyrics(Box(x, top, x + w, top + h), b)
            top + h
        }
        is Block.Unknown -> paragraph(listOf(Span("A ${b.type.ifEmpty { "new kind of" }} block this app can't draw yet", Font.SMALL)), x, top, w, Ink.MUTED, out)
    }

    // ── text ──

    /** A wrapped line: its pieces, each placed from the line's left edge. */
    data class Line(val pieces: List<Pair<Float, Span>>, val height: Float, val ascent: Float)

    /**
     * Greedy wrapping by words, in the fonts given. [keepSpaces]: spaces count as written, as in a message or code, rather
     * than collapsing at line starts. A newline always breaks. A word wider than the line is broken by characters.
     */
    fun wrap(spans: List<Span>, width: Float, keepSpaces: Boolean = false): List<Line> {
        val lines = ArrayList<Line>()
        var pieces = ArrayList<Pair<Float, Span>>()
        var x = 0f
        val minFont = spans.firstOrNull()?.font ?: Font.BODY
        fun endLine() {
            // trailing spaces don't count towards the line, so drop them unless they're what was written
            if (!keepSpaces) while (pieces.isNotEmpty() && pieces.last().second.text.isBlank()) pieces.removeAt(pieces.size - 1)
            val fonts = pieces.map { it.second.font }.ifEmpty { listOf(minFont) }
            lines += Line(pieces, fonts.maxOf { m.lineHeight(it) }, fonts.maxOf { m.ascent(it) })
            pieces = ArrayList()
            x = 0f
        }
        for (span in spans) {
            for (token in TOKEN.findAll(span.text).map { it.value }) {
                if (token == "\n") {
                    endLine()
                    continue
                }
                val isSpace = token[0] == ' ' || token[0] == '\t'
                if (isSpace && !keepSpaces && pieces.isEmpty()) continue
                val tw = m.width(token, span.font)
                if (x + tw <= width || (pieces.isEmpty() && tw <= width)) {
                    pieces += x to Span(token, span.font)
                    x += tw
                    continue
                }
                if (isSpace) {
                    // the space falls at the break
                    if (keepSpaces) {
                        var rest = token
                        while (rest.isNotEmpty()) {
                            val n = charsFitting(rest, span.font, width - x).coerceAtLeast(if (pieces.isEmpty()) 1 else 0)
                            if (n == 0) { endLine(); continue }
                            pieces += x to Span(rest.take(n), span.font)
                            x += m.width(rest.take(n), span.font)
                            rest = rest.drop(n)
                            if (rest.isNotEmpty()) endLine()
                        }
                    } else {
                        endLine()
                    }
                    continue
                }
                if (pieces.isNotEmpty() && tw <= width) {
                    endLine()
                    pieces += 0f to Span(token, span.font)
                    x = tw
                    continue
                }
                // longer than a whole line: break it where it must
                var rest = token
                while (rest.isNotEmpty()) {
                    var n = charsFitting(rest, span.font, width - x)
                    if (n == 0 && pieces.isNotEmpty()) {
                        endLine()
                        continue
                    }
                    if (n == 0) n = 1
                    val part = rest.take(n)
                    pieces += x to Span(part, span.font)
                    x += m.width(part, span.font)
                    rest = rest.drop(n)
                    if (rest.isNotEmpty()) endLine()
                }
            }
        }
        endLine()
        return lines
    }

    /** How many of [s]'s characters fit in [room]. */
    private fun charsFitting(s: String, font: Font, room: Float): Int {
        if (room <= 0f) return 0
        var lo = 0
        var hi = s.length
        while (lo < hi) {
            val mid = (lo + hi + 1) / 2
            if (m.width(s.take(mid), font) <= room) lo = mid else hi = mid - 1
        }
        return lo
    }

    /** Wrapped text from [top], as Text ops; returns where it ends. */
    private fun paragraph(spans: List<Span>, x: Float, top: Float, w: Float, ink: Ink, out: Out, keepSpaces: Boolean = false, inks: (Span) -> Ink = { if (it.font == Font.MONO && ink == Ink.TEXT) Ink.CYAN else ink }): Float =
        lines(clamp(spans, w, fit.lines, keepSpaces), x, top, out, inks)

    private fun height(spans: List<Span>, w: Float, keepSpaces: Boolean = false) = clamp(spans, w, fit.lines, keepSpaces).sumOf { it.height.toDouble() }.toFloat()

    /** Text in this layout's size. */
    private fun text(x: Float, baseline: Float, text: String, font: Font, ink: Ink) = Op.Text(x, baseline, text, font, ink, fit.scale)

    // ── blocks ──

    private fun callout(b: Block.Callout, x: Float, top: Float, w: Float, out: Out): Float {
        val (accent, soft) = toneInks(b.tone)
        val bar = 4f * unit
        val inner = w - pad * 2 - bar
        val start = out.ops.size
        var y = top + pad
        b.title?.let { y = paragraph(listOf(Span(it, Font.BOLD)), x + bar + pad, y, inner, accent, out) + 4f * unit }
        y = paragraph(rich(b.text), x + bar + pad, y, inner, Ink.TEXT, out) + pad
        out.ops.add(start, Op.Rect(Box(x, top, x + bar, y), accent, radius = 2f * unit))
        out.ops.add(start, Op.Rect(Box(x, top, x + w, y), soft, radius = radius))
        return y
    }

    private fun stats(b: Block.Stats, x: Float, top: Float, w: Float, out: Out): Float {
        val cols = max(1, min(b.items.size, floor(w / (170f * unit)).toInt()))
        val spacing = 10f * unit
        val tileW = (w - spacing * (cols - 1)) / cols
        val inner = tileW - pad * 2
        var y = top
        for (row in b.items.chunked(cols)) {
            val heights = row.map { s ->
                height(listOf(Span(s.label.uppercase(), Font.SMALL_BOLD)), inner) + 4f * unit + height(listOf(Span(s.value, Font.STAT)), inner) +
                    (s.hint?.let { 4f * unit + height(listOf(Span(it, Font.SMALL)), inner) } ?: 0f)
            }
            val rowH = heights.max() + pad * 2
            row.forEachIndexed { i, s ->
                val tx = x + i * (tileW + spacing)
                out.ops += Op.Rect(Box(tx, y, tx + tileW, y + rowH), Ink.GLASS, Ink.LINE, radius)
                var ty = paragraph(listOf(Span(s.label.uppercase(), Font.SMALL_BOLD)), tx + pad, y + pad, inner, Ink.MUTED, out) + 4f * unit
                ty = paragraph(listOf(Span(s.value, Font.STAT)), tx + pad, ty, inner, s.tone?.let { toneInks(it).first } ?: Ink.TEXT, out)
                s.hint?.let { paragraph(listOf(Span(it, Font.SMALL)), tx + pad, ty + 4f * unit, inner, Ink.MUTED, out) }
            }
            y += rowH + spacing
        }
        return y - spacing
    }

    private fun kv(b: Block.Kv, x: Float, top: Float, w: Float, out: Out): Float {
        val keyW = min(w * 0.4f, b.items.maxOf { m.width(it.first, Font.SMALL_BOLD) } + 2f * unit)
        val valueX = x + keyW + 14f * unit
        val valueW = w - keyW - 14f * unit
        var y = top
        b.items.forEachIndexed { i, (k, v) ->
            if (i > 0) out.ops += Op.Line(x, y, x + w, y, Ink.LINE, 1f)
            val rowTop = y + 6f * unit
            val keyEnd = paragraph(listOf(Span(k, Font.SMALL_BOLD)), x, rowTop + (m.ascent(Font.BODY) - m.ascent(Font.SMALL_BOLD)), keyW, Ink.MUTED, out)
            val valueEnd = paragraph(rich(v), valueX, rowTop, valueW, Ink.TEXT, out)
            y = max(keyEnd, valueEnd) + 6f * unit
        }
        return y
    }

    private fun bullets(b: Block.Bullets, x: Float, top: Float, w: Float, out: Out): Float {
        val markers = b.items.indices.map { if (b.ordered) "${it + 1}." else "•" }
        val indent = markers.maxOf { m.width(it, Font.BOLD) } + 10f * unit
        var y = top
        b.items.forEachIndexed { i, item ->
            if (i > 0) y += 4f * unit
            out.ops += text(x, y + m.ascent(Font.BODY), markers[i], Font.BOLD, Ink.CYAN)
            y = paragraph(rich(item), x + indent, y, w - indent, Ink.TEXT, out)
        }
        return y
    }

    private fun steps(b: Block.Steps, x: Float, top: Float, w: Float, out: Out): Float {
        val r = 9f * unit
        val indent = r * 2 + 12f * unit
        var y = top
        b.items.forEachIndexed { i, s ->
            if (i > 0) y += 8f * unit
            val cy = y + m.lineHeight(Font.BOLD) / 2
            val ink = when (s.status) {
                StepStatus.DONE -> Ink.TEAL
                StepStatus.ACTIVE -> Ink.CYAN
                StepStatus.FAILED -> Ink.RED
                StepStatus.PENDING -> Ink.MUTED
            }
            val start = y
            y = paragraph(listOf(Span(s.title, Font.BOLD)), x + indent, y, w - indent, if (s.status == StepStatus.PENDING) Ink.MUTED else Ink.TEXT, out)
            s.detail?.let { y = paragraph(rich(it), x + indent, y + 2f * unit, w - indent, Ink.MUTED, out, inks = { Ink.MUTED }) }
            if (i < b.items.size - 1) out.ops += Op.Line(x + r, cy + r, x + r, y + 8f * unit + m.lineHeight(Font.BOLD) / 2 - r, Ink.LINE_STRONG, 2f * unit)
            out.ops += Op.Dot(x + r, cy, r, ink, filled = s.status == StepStatus.DONE || s.status == StepStatus.FAILED)
            val mark = when (s.status) {
                StepStatus.DONE -> "✓"
                StepStatus.FAILED -> "✗"
                StepStatus.ACTIVE -> "•"
                StepStatus.PENDING -> ""
            }
            if (mark.isNotEmpty()) out.ops += text(x + r - m.width(mark, Font.SMALL_BOLD) / 2, cy - m.lineHeight(Font.SMALL_BOLD) / 2 + m.ascent(Font.SMALL_BOLD), mark, Font.SMALL_BOLD, if (s.status == StepStatus.ACTIVE) Ink.CYAN else Ink.TEXT)
            if (y < start + r * 2) y = start + r * 2
        }
        return y
    }

    /**
     * Column widths for a table [w] wide: what each needs if they all fit, stretched to the width; otherwise each gets an equal
     * share at most, and what the narrow ones leave goes to the wide ones by how much more they need. Cells then wrap.
     */
    fun columns(natural: List<Float>, w: Float): List<Float> {
        if (natural.isEmpty()) return emptyList()
        val total = natural.sum()
        if (total <= w) return natural.map { it + (w - total) * (it / total) }
        val share = w / natural.size
        val base = natural.map { min(it, share) }
        val spare = w - base.sum()
        val excess = natural.zip(base) { n, b -> n - b }
        val excessTotal = excess.sum()
        return base.zip(excess) { b, e -> b + if (excessTotal > 0) spare * e / excessTotal else 0f }
    }

    /**
     * A table: every column at least its padding and about three glyphs wide, so no cell spills into the next; more
     * columns than that allows shows the first ones and a line saying how many more there are. A cell takes
     * [TABLE_CELL_LINES] lines at most, ending in an ellipsis.
     */
    private fun table(b: Block.Table, x: Float, top: Float, w: Float, out: Out): Float {
        val all = max(b.columns.size, b.rows.maxOfOrNull { it.size } ?: 0)
        if (all == 0) return top
        val cellPad = 8f * unit
        val minCol = cellPad * 2 + 3 * m.width("M", Font.BODY)
        val n = min(all, max(1, (w / minCol).toInt()))
        val header = (0 until n).map { b.columns.getOrElse(it) { "" } }
        val natural = (0 until n).map { c ->
            max(minCol, max(m.width(header[c].uppercase(), Font.SMALL_BOLD), b.rows.maxOfOrNull { r -> longestLine(r.getOrElse(c) { "" }, Font.BODY) } ?: 0f) + cellPad * 2)
        }
        val widths = columns(natural, w)
        val starts = widths.runningFold(x) { acc, cw -> acc + cw }
        var y = top
        fun row(cells: List<String>, font: Font, ink: Ink) {
            val rowTop = y + 6f * unit
            var bottom = rowTop
            for (c in 0 until n) {
                val text = cells.getOrElse(c) { "" }
                val spans = listOf(Span(if (font == Font.SMALL_BOLD) text.uppercase() else text, font))
                val end = lines(clamp(spans, widths[c] - cellPad * 2, min(fit.lines, TABLE_CELL_LINES)), starts[c] + cellPad, rowTop, out) { ink }
                bottom = max(bottom, end)
            }
            y = bottom + 6f * unit
        }
        out.ops += Op.Rect(Box(x, y, x + w, y + m.lineHeight(Font.SMALL_BOLD) + 12f * unit), Ink.GLASS, radius = 4f * unit)
        row(header, Font.SMALL_BOLD, Ink.MUTED)
        out.ops += Op.Line(x, y, x + w, y, Ink.LINE_STRONG, 1.5f)
        b.rows.forEachIndexed { i, r ->
            if (i > 0) out.ops += Op.Line(x, y, x + w, y, Ink.LINE, 1f)
            row(r, Font.BODY, Ink.TEXT)
        }
        if (n < all) {
            val left = all - n
            val note = oneLine("$left more ${if (left == 1) "column" else "columns"} on the phone when parked", Font.SMALL_BOLD, w)
            out.ops += text(x, y + 4f * unit + m.ascent(Font.SMALL_BOLD), note, Font.SMALL_BOLD, Ink.AMBER)
            y += 4f * unit + m.lineHeight(Font.SMALL_BOLD)
        }
        return y
    }

    private fun longestLine(text: String, font: Font) = text.split('\n').maxOf { m.width(it, font) }

    private fun chart(b: Block.Chart, x: Float, top: Float, w: Float, out: Out): Float {
        var y = top
        b.title?.let { y = paragraph(listOf(Span(it, Font.BOLD)), x, y, w, Ink.TEXT, out) + 6f * unit }
        val colours = listOf(Ink.CYAN, Ink.AMBER, Ink.VIOLET, Ink.TEAL)
        if (b.series.size > 1) {
            var lx = x
            var ly = y
            val lh = m.lineHeight(Font.SMALL)
            b.series.forEachIndexed { i, s ->
                val name = oneLine(s.name, Font.SMALL, w - 34f * unit)
                val itemW = 16f * unit + m.width(name, Font.SMALL) + 18f * unit
                if (lx + itemW > x + w && lx > x) {
                    lx = x
                    ly += lh
                }
                out.ops += Op.Rect(Box(lx, ly + lh / 2 - 5f * unit, lx + 10f * unit, ly + lh / 2 + 5f * unit), colours[i % 4], radius = 2f * unit)
                out.ops += text(lx + 16f * unit, ly + m.ascent(Font.SMALL), name, Font.SMALL, Ink.MUTED)
                lx += itemW
            }
            y = ly + lh + 6f * unit
        }
        val n = b.labels.size
        val values = b.series.flatMap { it.values.take(n) }.filterNotNull()
        val unitText = b.unit.orEmpty()
        val lo = min(0.0, values.minOrNull() ?: 0.0)
        val hi = max(lo + 1e-9, values.maxOrNull() ?: 1.0)
        val ticks = niceTicks(lo, hi)
        val top0 = ticks.first()
        val top1 = ticks.last()
        // the axis's labels never take more than half the width, whatever the unit
        val axisW = min(ticks.maxOf { m.width(PanelParser.number(it) + unitText, Font.SMALL) } + 8f * unit, w / 2)
        val plotH = min(min(w * 0.5f, 240f * unit), fit.imageCap?.let { it * unit } ?: Float.MAX_VALUE)
        val plot = Box(x + axisW, y + m.lineHeight(Font.SMALL) / 2, x + w, y + m.lineHeight(Font.SMALL) / 2 + plotH)
        fun py(v: Double) = (plot.b - (v - top0) / (top1 - top0) * plot.height).toFloat()
        for (t in ticks) {
            out.ops += Op.Line(plot.l, py(t), plot.r, py(t), if (t == 0.0) Ink.LINE_STRONG else Ink.LINE, 1f)
            val label = oneLine(PanelParser.number(t) + unitText, Font.SMALL, axisW - 8f * unit)
            out.ops += text(max(x, plot.l - 6f * unit - m.width(label, Font.SMALL)), py(t) - m.lineHeight(Font.SMALL) / 2 + m.ascent(Font.SMALL), label, Font.SMALL, Ink.MUTED)
        }
        val band = plot.width / max(1, n)
        if (b.bars) {
            val k = b.series.size
            val groupW = min(band * 0.7f, 28f * unit * k)
            val barW = groupW / k
            for (i in 0 until n) for ((si, s) in b.series.withIndex()) {
                val v = s.values.getOrNull(i) ?: continue
                val bx = plot.l + band * i + (band - groupW) / 2 + barW * si
                val y0 = py(0.0.coerceIn(top0, top1))
                val y1 = py(v)
                out.ops += Op.Rect(Box(bx + 1f, min(y0, y1), bx + barW - 1f, max(y0, y1)), colours[si % 4], radius = 2f * unit)
            }
        } else {
            for ((si, s) in b.series.withIndex()) {
                // a gap in the values is a gap in the line
                var run = ArrayList<Pair<Float, Float>>()
                for (i in 0 until n) {
                    val v = s.values.getOrNull(i)
                    if (v == null) {
                        if (run.size > 1) out.ops += Op.Poly(run, colours[si % 4], 3f * unit)
                        run = ArrayList()
                        continue
                    }
                    run += (plot.l + band * i + band / 2) to py(v)
                }
                if (run.size > 1) out.ops += Op.Poly(run, colours[si % 4], 3f * unit)
                for (i in 0 until n) s.values.getOrNull(i)?.let { out.ops += Op.Dot(plot.l + band * i + band / 2, py(it), 4f * unit, colours[si % 4]) }
            }
        }
        // every label when they fit; otherwise every k-th, so none overlaps another. One wider than the plot is cut short.
        val labels = b.labels.map { oneLine(it, Font.SMALL, plot.width) }
        val widest = labels.maxOfOrNull { m.width(it, Font.SMALL) } ?: 0f
        val every = max(1, ceil((widest + 8f * unit) / band).toInt())
        val ly = plot.b + 4f * unit
        for (i in 0 until n step every) {
            val label = labels[i]
            val lw = m.width(label, Font.SMALL)
            val cx = (plot.l + band * i + band / 2 - lw / 2).coerceIn(plot.l, max(plot.l, plot.r - lw))
            out.ops += text(cx, ly + m.ascent(Font.SMALL), label, Font.SMALL, Ink.MUTED)
        }
        return ly + m.lineHeight(Font.SMALL)
    }

    /** Round steps from [lo] to [hi], 3 to 6 of them, starting and ending on a step. */
    fun niceTicks(lo: Double, hi: Double): List<Double> {
        val span = hi - lo
        val raw = span / 4
        val mag = 10.0.pow(floor(log10(raw)))
        val step = listOf(1.0, 2.0, 2.5, 5.0, 10.0).map { it * mag }.first { span / it <= 5 }
        val first = floor(lo / step) * step
        val last = ceil(hi / step) * step
        val out = ArrayList<Double>()
        var t = first
        while (t <= last + step / 2) {
            out += (Math.round(t / step) * step).let { if (it == -0.0) 0.0 else it }
            t += step
        }
        return out
    }

    private fun progress(b: Block.Progress, x: Float, top: Float, w: Float, out: Out): Float {
        val fraction = (b.value / b.max).coerceIn(0.0, 1.0).toFloat()
        val pct = "${PanelParser.number(b.value / b.max * 100)}%"
        val pctW = m.width(pct, Font.BOLD)
        var y = paragraph(rich(b.label), x, top, w - pctW - 12f * unit, Ink.TEXT, out)
        out.ops += text(x + w - pctW, top + m.ascent(Font.BODY), pct, Font.BOLD, Ink.TEXT)
        y += 6f * unit
        val h = 10f * unit
        val ink = b.tone?.let { toneInks(it).first } ?: Ink.CYAN
        out.ops += Op.Rect(Box(x, y, x + w, y + h), Ink.LINE, radius = h / 2)
        if (fraction > 0f) out.ops += Op.Rect(Box(x, y, x + max(h, w * fraction), y + h), ink, radius = h / 2)
        return y + h
    }

    private fun code(b: Block.Code, x: Float, top: Float, w: Float, out: Out): Float {
        val start = out.ops.size
        var y = top + pad
        b.language?.let { y = paragraph(listOf(Span(it.uppercase(), Font.SMALL_BOLD)), x + pad, y, w - pad * 2, Ink.MUTED, out) + 4f * unit }
        y = paragraph(listOf(Span(b.code.trimEnd('\n'), Font.MONO)), x + pad, y, w - pad * 2, Ink.TEXT, out, keepSpaces = true, inks = { Ink.TEXT }) + pad
        out.ops.add(start, Op.Rect(Box(x, top, x + w, y), Ink.CODE, Ink.LINE, radius))
        return y
    }

    private fun task(b: Block.TaskCard, x: Float, top: Float, w: Float, out: Out): Float {
        val ink = statusInk(b.status)
        val start = out.ops.size
        val dot = 7f * unit
        val inner = w - pad * 3 - dot * 2
        var y = paragraph(listOf(Span(b.title, Font.BOLD)), x + pad * 2 + dot * 2, top + pad, inner, Ink.TEXT, out)
        val detail = listOfNotNull(b.status.replace('_', ' '), b.outpost?.let { "on $it" }).joinToString(" · ")
        y = paragraph(listOf(Span(detail, Font.SMALL_BOLD)), x + pad * 2 + dot * 2, y + 2f * unit, inner, ink, out) + pad
        out.ops.add(start, Op.Dot(x + pad + dot, top + pad + m.lineHeight(Font.BOLD) / 2, dot, ink))
        out.ops.add(start, Op.Rect(Box(x, top, x + w, y), Ink.GLASS, Ink.LINE_STRONG, radius))
        return y
    }

    /** Buttons as [layout] draws them, wrapping onto rows; a long label takes two lines at most. The car uses [carButtons]. */
    private fun actions(b: Block.Actions, x: Float, top: Float, w: Float, out: Out): Float {
        val spacing = 10f * unit
        val bh = max(m.lineHeight(Font.BOLD) + pad * 2, MIN_BUTTON_HEIGHT * unit) // a finger's worth, on a car screen
        var bx = x
        var by = top
        var rowH = 0f
        for (a in b.items) {
            val inner = max(1f, min(w - pad * 4, m.width(a.label, Font.BOLD)))
            val lines = clamp(listOf(Span(a.label, Font.BOLD)), inner, 2)
            val bw = max(inner + pad * 4, MIN_BUTTON_WIDTH * unit).coerceAtMost(w)
            val h = max(bh, lines.sumOf { it.height.toDouble() }.toFloat() + pad * 2)
            if (bx > x && bx + bw > x + w) {
                bx = x
                by += rowH + spacing
                rowH = 0f
            }
            rowH = max(rowH, h)
            val box = Box(bx, by, bx + bw, by + h)
            out.ops += Op.Rect(box, Ink.CYAN_SOFT, Ink.CYAN, radius)
            var ly = by + (h - lines.sumOf { it.height.toDouble() }.toFloat()) / 2
            for (line in lines) {
                val lw = line.pieces.lastOrNull()?.let { it.first + m.width(it.second.text, it.second.font) } ?: 0f
                for ((px, span) in line.pieces) out.ops += text(bx + (bw - lw) / 2 + px, ly + line.ascent, span.text, span.font, Ink.CYAN)
                ly += line.height
            }
            out.hits += Hit(box, a.say)
            bx += bw + spacing
        }
        return by + rowH
    }

    private fun html(b: Block.Html, x: Float, top: Float, w: Float, out: Out): Float {
        val natural = media.htmlHeight(b.html, w) ?: ((b.height ?: 240) * unit)
        val cap = fit.imageCap?.let { it * unit }
        if (cap == null || natural <= cap) {
            out.ops += Op.Page(Box(x, top, x + w, top + natural), b.html)
            return top + natural
        }
        // squeezed, its rendering is drawn smaller to fit the box, at its own shape, but never with its text below
        // MIN_TEXT_SCALE: past that the painter shows its top at that scale (PanelPainter), and a line says there's more
        if (cap >= natural * MIN_TEXT_SCALE || !fit.cropHtml) {
            // as small as asked, but no smaller than it reads: cropping comes last, after all else (see levels)
            val h = max(cap, natural * MIN_TEXT_SCALE)
            out.ops += Op.Page(Box(x, top, x + w, top + h), b.html)
            return top + h
        }
        val boxH = max(0f, cap - markerHeight())
        out.ops += Op.Page(Box(x, top, x + w, top + boxH), b.html)
        out.ops += marker(top + boxH).copy(x = x, scale = fit.scale)
        return top + boxH + markerHeight()
    }

    /** [text] on one line in [width], ending in an ellipsis if it's cut short. */
    private fun oneLine(text: String, font: Font, width: Float): String =
        clamp(listOf(Span(text, font)), max(1f, width), 1).firstOrNull()?.pieces?.joinToString("") { it.second.text } ?: ""

    private fun message(b: Block.Message, x: Float, top: Float, w: Float, out: Out): Float {
        val (accent, soft) = when (b.direction) {
            Direction.DRAFT -> Ink.AMBER to Ink.AMBER_SOFT
            Direction.INCOMING -> Ink.CYAN to Ink.CYAN_SOFT
            Direction.SENT -> Ink.TEAL to Ink.TEAL_SOFT
        }
        val start = out.ops.size
        val bar = 5f * unit
        val inner = w - pad * 2 - bar
        val lead = when (b.direction) {
            Direction.DRAFT -> "Draft to "
            Direction.INCOMING -> "From "
            Direction.SENT -> "Sent to "
        }
        var y = top + pad
        var room = inner
        if (b.direction == Direction.DRAFT) {
            // the pill says it's not gone, at the top right, before anything else is placed
            val pill = "NOT SENT"
            val pw = m.width(pill, Font.SMALL_BOLD) + 16f * unit
            val ph = m.lineHeight(Font.SMALL_BOLD) + 6f * unit
            val px = x + w - pad - pw
            out.ops += Op.Rect(Box(px, y, px + pw, y + ph), null, Ink.AMBER, ph / 2)
            out.ops += text(px + 8f * unit, y + 3f * unit + m.ascent(Font.SMALL_BOLD), pill, Font.SMALL_BOLD, Ink.AMBER)
            room = inner - pw - 10f * unit
        }
        y = paragraph(listOf(Span(lead, Font.BOLD), Span(b.who, Font.BOLD)), x + bar + pad, y, room, accent, out)
        val meta = listOfNotNull(b.via, b.at).joinToString(" · ")
        if (meta.isNotEmpty()) y = paragraph(listOf(Span(meta, Font.SMALL)), x + bar + pad, y, inner, Ink.MUTED, out)
        y += 8f * unit
        // exactly as written: no markdown, every space and newline
        y = paragraph(listOf(Span(b.text, Font.BODY)), x + bar + pad, y, inner, Ink.TEXT, out, keepSpaces = true) + pad
        out.ops.add(start, Op.Rect(Box(x, top, x + bar, y), accent, radius = 2f * unit))
        out.ops.add(start, Op.Rect(Box(x, top, x + w, y), soft, accent, radius, dashed = b.direction == Direction.DRAFT))
        return y
    }

    private fun image(b: Block.Image, x: Float, top: Float, w: Float, out: Out): Float {
        val size = media.imageSize(b.source)?.takeIf { it.first > 0 && it.second > 0 }
        val shape = size?.let { it.second.toFloat() / it.first } ?: (9f / 16)
        var h = w * shape
        var iw = w
        // too tall, it's narrowed to keep its shape, never cropped
        val maxH = min(w * 3, fit.imageCap?.let { it * unit } ?: Float.MAX_VALUE)
        if (h > maxH) {
            h = maxH
            iw = h / shape
        }
        val box = Box(x + (w - iw) / 2, top, x + (w - iw) / 2 + iw, top + h)
        out.ops += Op.Picture(box, b.source)
        var y = top + h
        b.alt?.let { y = paragraph(listOf(Span(it, Font.SMALL)), x, y + 6f * unit, w, Ink.MUTED, out) }
        return y
    }

    /**
     * A product card, so the picture and what it is can be read at once: the picture on the left, fitted to about 40% of
     * the width at its own shape and no taller than [PRODUCT_MAX_HEIGHT], and the title, price and details on the right.
     * Unlike other blocks, its text is cut short with an ellipsis past a few lines, so the card stays beside its picture.
     * Too narrow for two columns, the picture goes on top. Until the picture arrives, or if it can't, its box holds a
     * placeholder.
     */
    private fun product(b: Block.Product, x: Float, top: Float, w: Float, out: Out): Float {
        val start = out.ops.size
        val inner = w - pad * 2
        val spacing = 14f * unit
        val imageW = inner * PRODUCT_IMAGE_SHARE
        val row = inner - imageW - spacing >= PRODUCT_MIN_TEXT * unit
        val maxW = if (row) imageW else inner
        val maxH = min(PRODUCT_MAX_HEIGHT, fit.imageCap ?: PRODUCT_MAX_HEIGHT) * unit
        val size = media.imageSize(b.source)?.takeIf { it.first > 0 && it.second > 0 }
        val (iw, ih) = if (size != null) {
            val scale = min(maxW / size.first, maxH / size.second)
            size.first * scale to size.second * scale
        } else {
            maxW to min(maxW * 3 / 4, maxH)
        }
        val il = x + pad + (maxW - iw) / 2
        out.ops += Op.Picture(Box(il, top + pad, il + iw, top + pad + ih), b.source)

        val tx = if (row) x + pad + imageW + spacing else x + pad
        val tw = if (row) inner - imageW - spacing else inner
        var y = if (row) top + pad else top + pad + ih + 10f * unit
        val plain = { ink: Ink -> { _: Span -> ink } }
        // squeezed: the title and the subtitle shorter, each detail on one line, then no note, then fewer details
        val trim = fit.productTrim
        fun cap(n: Int) = min(n, fit.lines)
        y = lines(clamp(listOf(Span(b.title, Font.BOLD)), tw, cap(if (trim) 2 else 3)), tx, y, out, plain(Ink.TEXT))
        b.subtitle?.let { y = lines(clamp(listOf(Span(it, Font.SMALL)), tw, cap(if (trim) 1 else 2)), tx, y + 2f * unit, out, plain(Ink.MUTED)) }
        b.price?.let { y = lines(clamp(listOf(Span(it, Font.STAT)), tw, 1), tx, y + 4f * unit, out, plain(Ink.TEAL)) }
        val details = b.details.take(fit.details)
        if (details.isNotEmpty()) y += 6f * unit
        for ((k, v) in details) {
            val spans = if (k.isBlank()) listOf(Span(v, Font.BODY)) else listOf(Span("$k  ", Font.SMALL_BOLD), Span(v, Font.BODY))
            y = lines(clamp(spans, tw, cap(if (trim) 1 else 2)), tx, y + 2f * unit, out) { if (it.font == Font.SMALL_BOLD) Ink.MUTED else Ink.TEXT }
        }
        if (fit.note) b.note?.let { y = lines(clamp(listOf(Span(it, Font.SMALL)), tw, cap(if (trim) 2 else 3)), tx, y + 6f * unit, out, plain(Ink.MUTED)) }

        val bottom = max(top + pad + ih, y) + pad
        out.ops.add(start, Op.Rect(Box(x, top, x + w, bottom), Ink.GLASS, Ink.LINE, radius))
        return bottom
    }

    /** [spans] wrapped to [width], at most [maxLines] of them; if that cuts anything, the last line ends in an ellipsis. */
    fun clamp(spans: List<Span>, width: Float, maxLines: Int, keepSpaces: Boolean = false): List<Line> {
        val all = wrap(spans, width, keepSpaces)
        if (all.size <= maxLines) return all
        val last = all[maxLines - 1]
        val pieces = ArrayList(last.pieces)
        val font = pieces.lastOrNull()?.second?.font ?: spans.first().font
        val dots = m.width(ELLIPSIS, font)
        while (pieces.isNotEmpty()) {
            val (px, span) = pieces.last()
            if (span.text.isNotBlank() && px + m.width(span.text, span.font) + dots <= width) break
            pieces.removeAt(pieces.size - 1)
            val shorter = span.text.dropLast(1).trimEnd()
            if (shorter.isNotEmpty()) pieces += px to Span(shorter, span.font)
        }
        val end = pieces.lastOrNull()?.let { it.first + m.width(it.second.text, it.second.font) } ?: 0f
        pieces += end to Span(ELLIPSIS, pieces.lastOrNull()?.second?.font ?: font)
        return all.take(maxLines - 1) + Line(pieces, last.height, last.ascent)
    }

    /** Wrapped lines from [top], as Text ops; returns where they end. */
    private fun lines(lines: List<Line>, x: Float, top: Float, out: Out, ink: (Span) -> Ink): Float {
        var y = top
        for (line in lines) {
            for ((px, span) in line.pieces) if (span.text.isNotBlank()) out.ops += text(x + px, y + line.ascent, span.text, span.font, ink(span))
            y += line.height
        }
        return y
    }

    private fun toneInks(t: Tone): Pair<Ink, Ink> = when (t) {
        Tone.NEUTRAL -> Ink.MUTED to Ink.GLASS
        Tone.INFO -> Ink.CYAN to Ink.CYAN_SOFT
        Tone.GOOD -> Ink.TEAL to Ink.TEAL_SOFT
        Tone.WARN -> Ink.AMBER to Ink.AMBER_SOFT
        Tone.BAD -> Ink.RED to Ink.RED_SOFT
    }

    private fun statusInk(status: String): Ink = when (status) {
        "done", "completed", "succeeded" -> Ink.TEAL
        "failed", "error" -> Ink.RED
        "running", "active", "finishing" -> Ink.CYAN
        "queued", "pending", "waiting", "reconnecting", "dispatching" -> Ink.AMBER
        else -> Ink.MUTED
    }

    companion object {
        private val TOKEN = Regex("\n|[ \t]+|[^ \t\n]+")
        private const val ELLIPSIS = "…"

        /** A product card's picture: its share of the card's inner width, and its height at most, in units. */
        const val PRODUCT_IMAGE_SHARE = 0.4f
        const val PRODUCT_MAX_HEIGHT = 220f

        /** The narrowest the text beside a product's picture may be, in units, before the picture goes on top. */
        const val PRODUCT_MIN_TEXT = 150f

        /** Fitting a panel to the screen: the caps on a picture's height to try, in units, from none. */
        val IMAGE_CAPS: List<Float?> = listOf(null, 220f, 170f, 130f, 100f, 80f)

        /** Then the caps on a paragraph's lines. */
        val LINE_CAPS = listOf(8, 6, 4, 3, 2)

        /** Then the text's sizes, to [MIN_TEXT_SCALE]: body text 21 units high at full size, 18.5 at the least, still readable at a glance. */
        val TEXT_SCALES = listOf(0.94f, 0.88f)
        const val MIN_TEXT_SCALE = 0.88f

        /** The smallest a button may be, in units: a finger's worth on a car screen, whatever squeezing the panel needs. */
        const val MIN_BUTTON_HEIGHT = 56f
        const val MIN_BUTTON_WIDTH = 96f

        /** The most buttons a car panel shows; HQ refuses more for the car (CAR_MAX_BUTTONS in garth-tools.ts). */
        const val CAR_MAX_BUTTONS = 3

        /** The most lines a table cell takes, even with room. */
        const val TABLE_CELL_LINES = 3

        /** Said at the bottom of a panel when even its smallest layout didn't fit, so something was left off. */
        const val MORE_WHEN_PARKED = "More on the phone when parked"

        /** The web's text block markup: **bold** and `code`; anything unpaired stays as written. */
        fun rich(text: String): List<Span> {
            val out = ArrayList<Span>()
            val re = Regex("""\*\*(.+?)\*\*|`([^`]+)`""", RegexOption.DOT_MATCHES_ALL)
            var at = 0
            for (m in re.findAll(text)) {
                if (m.range.first > at) out += Span(text.substring(at, m.range.first), Font.BODY)
                out += if (m.groups[1] != null) Span(m.groupValues[1], Font.BOLD) else Span(m.groupValues[2], Font.MONO)
                at = m.range.last + 1
            }
            if (at < text.length) out += Span(text.substring(at), Font.BODY)
            return out.ifEmpty { listOf(Span("", Font.BODY)) }
        }
    }
}
