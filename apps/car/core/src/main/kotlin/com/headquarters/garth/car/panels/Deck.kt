package com.headquarters.garth.car.panels

import kotlin.math.max
import kotlin.math.min

/**
 * The car screen's panels, one at a time, newest first, paged with an indicator: a car screen is too short to stack them,
 * and one whole panel is easier to read at a glance than parts of several. A new panel comes to the front, even if the
 * operator had hidden them; an update stays where it stands; a closed one goes. A panel never scrolls: it's laid out to
 * fit the screen ([PanelLayout.fitted]), since scrolling while driving is dangerous.
 *
 * Call it from one thread: the canvas's.
 */
class PanelDeck {
    var panels: List<Panel> = emptyList()
        private set
    var page = 0
        private set

    /** The operator put them away with the × button. They come back for a new panel, an update, or a tap on the chip. */
    var hidden = false
        private set

    val current: Panel? get() = if (hidden) null else panels.getOrNull(page)

    fun update(next: List<Panel>) {
        val before = panels.associateBy { it.id }
        val showing = panels.getOrNull(page)?.id
        panels = next
        val fresh = next.firstOrNull { it.id !in before }
        // karaoke's panel is updated every few seconds by itself: that mustn't bring back panels the operator put away
        val updated = next.any { p -> before[p.id]?.let { it.updatedAt != p.updatedAt } == true && p.blocks.none { it is Block.Lyrics } }
        when {
            fresh != null -> {
                page = next.indexOf(fresh)
                hidden = false
            }
            showing != null && next.any { it.id == showing } -> page = next.indexOfFirst { it.id == showing }
            else -> page = page.coerceIn(0, max(0, next.size - 1))
        }
        if (updated) hidden = false
        if (next.isEmpty()) hidden = false
    }

    fun next() = turn(1)
    fun previous() = turn(-1)

    private fun turn(by: Int) {
        if (panels.size < 2) return
        page = (page + by).coerceIn(0, panels.size - 1)
    }

    fun hide() {
        hidden = true
    }

    fun show() {
        hidden = false
    }
}

/** What a tap on the car screen meant. */
sealed interface TapOutcome {
    /** Not on a panel or one of its buttons: Talk, as it always was. */
    data object Talk : TapOutcome

    /** An action's button: its words go as the operator's message. */
    data class Say(val text: String) : TapOutcome

    /** The panel's own controls, or its content away from any button: nothing more to do. */
    data object Handled : TapOutcome
}

/** Where the orb and the panel go. The orb keeps the full height, as before; the panel keeps to the visible area. */
data class Areas(val orb: Box, val panel: Box?, val narrow: Boolean)

/** One frame of the car screen, worked out once and used both to draw it and to know what a tap hit. */
class Scene(
    val areas: Areas,
    val frame: PanelFrame?,
    /** With the panels hidden: the chip that brings them back. */
    val chip: Box?,
    val chipText: String?,
) {
    fun tap(x: Float, y: Float, deck: PanelDeck): TapOutcome {
        chip?.let {
            if (it.contains(x, y)) {
                deck.show()
                return TapOutcome.Handled
            }
        }
        val f = frame ?: return TapOutcome.Talk
        if (!f.box.contains(x, y)) return TapOutcome.Talk
        f.previous?.takeIf { it.contains(x, y) }?.let { deck.previous(); return TapOutcome.Handled }
        f.next?.takeIf { it.contains(x, y) }?.let { deck.next(); return TapOutcome.Handled }
        if (f.hide.contains(x, y)) {
            deck.hide()
            return TapOutcome.Handled
        }
        if (f.viewport.contains(x, y)) {
            val cx = x - f.viewport.l
            val cy = y - f.viewport.t
            f.laid.hits.firstOrNull { it.box.contains(cx, cy) }?.let { return TapOutcome.Say(it.say) }
        }
        return TapOutcome.Handled
    }
}

/** A panel on screen: its box, header and controls, the part its content goes in, and that content, fitted to it. */
class PanelFrame(
    val panel: Panel,
    val box: Box,
    val header: Box,
    val titleLines: List<PanelLayout.Line>,
    val pageText: String?,
    val previous: Box?,
    val next: Box?,
    val hide: Box,
    val viewport: Box,
    val laid: Laid,
    val page: Int,
    val pages: Int,
    /** The title's place shows the line saying what was left off ([Laid.note]), drawn as that line is. */
    val titleIsNote: Boolean = false,
)

/**
 * Lays the screen out. Wide (full screen, about 778 by 383 visible in the operator's car): the panel takes the right of the
 * visible area and the orb the left. Narrow (the dashboard card, 465 wide): the panel goes over the orb, which shows dimmed
 * around it. The host's visible area is honoured, so the action strip's Talk button never covers the panel.
 */
class SceneBuilder(private val m: Measure, private val unit: Float, private val media: Media = NoMedia) {
    private val layout = PanelLayout(m, unit, media)
    private var cached: Triple<Panel, Pair<Float, Float>, Int>? = null
    private var cachedLaid: Laid? = null

    /** Changes when a picture or an html block arrives, so the panel is laid out again with its real size. */
    var mediaVersion = 0

    fun areas(width: Int, height: Int, visible: Box?, panel: Boolean): Areas {
        val v = visible?.takeIf { it.width > 0 && it.height > 0 } ?: Box(0f, 0f, width.toFloat(), height.toFloat())
        val full = Box(v.l, 0f, v.r, height.toFloat())
        if (!panel) return Areas(full, null, false)
        val margin = 10f * unit
        val narrow = v.width < v.height * 1.5f
        if (narrow) return Areas(full, v.inset(margin), true)
        val orbW = min(v.width * 0.36f, v.height)
        return Areas(Box(v.l, 0f, v.l + orbW, height.toFloat()), Box(v.l + orbW, v.t + margin, v.r - margin, v.b - margin), false)
    }

    fun build(width: Int, height: Int, visible: Box?, deck: PanelDeck): Scene {
        val p = deck.current
        val areas = areas(width, height, visible, p != null)
        if (p == null) {
            if (deck.panels.isEmpty()) return Scene(areas, null, null, null)
            // hidden: a chip at the bottom right brings them back
            val n = deck.panels.size
            val text = if (n == 1) "Show panel" else "Show $n panels"
            val v = visible ?: Box(0f, 0f, width.toFloat(), height.toFloat())
            val w = m.width(text, Font.BOLD) + 40f * unit
            val h = max(m.lineHeight(Font.BOLD) + 20f * unit, 56f * unit)
            val chip = Box(v.r - 12f * unit - w, v.b - 12f * unit - h, v.r - 12f * unit, v.b - 12f * unit)
            return Scene(areas, null, chip, text)
        }
        val box = areas.panel!!
        val pad = 14f * unit
        val control = max(m.lineHeight(Font.TITLE) + 12f * unit, 52f * unit) // big enough to hit while driving
        val pages = deck.panels.size
        val hide = Box(box.r - control, box.t, box.r, box.t + control)
        val next = if (pages > 1) Box(hide.l - control, box.t, hide.l, box.t + control) else null
        val pageText = if (pages > 1) "${deck.page + 1} / $pages" else null
        val pageW = pageText?.let { m.width(it, Font.SMALL_BOLD) + 12f * unit } ?: 0f
        val previous = if (next != null) Box(next.l - pageW - control, box.t, next.l - pageW, box.t + control) else null
        val titleRight = (previous?.l ?: hide.l) - 6f * unit
        val titleW = max(40f * unit, titleRight - box.l - pad)
        fun viewportFor(title: List<PanelLayout.Line>): Box {
            val headerH = max(control, title.sumOf { it.height.toDouble() }.toFloat() + 16f * unit)
            return Box(box.l + pad, box.t + headerH + 6f * unit, box.r - pad, box.b - pad)
        }
        // the buttons' rows are kept first: the title takes two lines at most, and one if two would leave them no room
        val buttonsH = layout.buttonsHeight(p, box.width - pad * 2)
        var titleLines = layout.clamp(listOf(Span(p.title, Font.TITLE)), titleW, 2)
        if (titleLines.size > 1 && viewportFor(titleLines).height < buttonsH) titleLines = layout.clamp(listOf(Span(p.title, Font.TITLE)), titleW, 1)
        val viewport = viewportFor(titleLines)
        val header = Box(box.l, box.t, box.r, viewport.t - 6f * unit)
        val laid = laid(p, viewport.width, viewport.height)
        // what was left off, when the content had no room to say so: in the title's place, so it's never silent
        val note = laid.note
        if (note != null) titleLines = layout.clamp(listOf(Span(note, Font.TITLE)), titleW, titleLines.size)
        return Scene(areas, PanelFrame(p, box, header, titleLines, pageText, previous, next, hide, viewport, laid, deck.page, pages, titleIsNote = note != null), null, null)
    }

    private fun laid(p: Panel, width: Float, height: Float): Laid {
        val key = Triple(p, width to height, mediaVersion)
        val hit = cached
        if (hit != null && hit.first === p && hit.second == key.second && hit.third == mediaVersion) return cachedLaid!!
        return layout.fitted(p, width, height).also {
            cached = key
            cachedLaid = it
        }
    }
}
