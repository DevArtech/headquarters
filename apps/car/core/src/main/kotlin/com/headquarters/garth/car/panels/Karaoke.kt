package com.headquarters.garth.car.panels

import kotlin.math.abs
import kotlin.math.floor
import kotlin.math.max
import kotlin.math.min

/**
 * A lyric line from karaoke mode (HQ's karaoke.ts): when it starts, in ms from the track's start, its text, its words'
 * starts ([words], one per whitespace-separated word; ESTIMATED by HQ from a singing rate unless the lyrics had word
 * stamps), and when its singing ends ([end], 0 if HQ didn't say): no word is current after it.
 */
data class LyricLine(val t: Long, val text: String, val words: List<Long> = emptyList(), val end: Long = 0)

/** Which line and word are current, worked out from the panel's anchor by the phone's clock. Plain Kotlin, unit-tested. */
object Karaoke {
    /** Where playback is at [nowMs] by the phone's clock. Stands still while paused, never runs past the track. */
    fun position(b: Block.Lyrics, nowMs: Long): Long {
        val p = b.progressMs + if (b.playing) max(0L, nowMs - b.anchorMs) else 0L
        return if (b.durationMs > 0) min(p, b.durationMs) else p
    }

    /** The last line to have started by [pos], or -1 before the first. */
    fun currentLine(lines: List<LyricLine>, pos: Long): Int {
        var lo = 0
        var hi = lines.size - 1
        var at = -1
        while (lo <= hi) {
            val mid = (lo + hi) ushr 1
            if (lines[mid].t <= pos) {
                at = mid
                lo = mid + 1
            } else {
                hi = mid - 1
            }
        }
        return at
    }

    /** The current word, or -1 before the first and once the line's sung ([LyricLine.end]); -1 too if the times don't match the words. */
    fun currentWord(line: LyricLine?, pos: Long): Int {
        if (line == null || line.words.isEmpty() || line.words.size != words(line.text).size) return -1
        if (line.end > 0 && pos >= line.end) return -1
        return line.words.indexOfLast { it <= pos }
    }

    fun words(text: String): List<String> = text.split(WS).filter { it.isNotEmpty() }

    private val WS = Regex("\\s+")
}

/**
 * HQ's clock against the phone's, from the panel stream's frames. Each frame's receivedAt (the phone's clock) less its
 * sentAt (HQ's) is the clocks' offset plus how long the frame took to arrive. That delay is never negative and now and
 * then long (a slow mobile network, a stream backed up after a stall), and taking it as offset put the karaoke highlight
 * behind by all of it, until the next frame. So the least over the last [windowMs] is taken: the offset, plus only the
 * quickest delivery seen. A phone clock set back shows at once (a smaller sample); one set forward ages out with the window.
 * Thread-safe: the stream's thread calls it.
 */
class ClockSync(private val windowMs: Long = 120_000, private val most: Int = 64) {
    private val samples = ArrayDeque<Pair<Long, Long>>()

    /** The phone's clock less HQ's, from a frame sent at [sentAt] (HQ) and received at [receivedAt] (the phone). */
    @Synchronized
    fun ahead(receivedAt: Long, sentAt: Long): Long {
        // a sample from the phone's future: its clock was set back since, so the samples before are off
        samples.removeAll { it.first > receivedAt }
        samples.addLast(receivedAt to receivedAt - sentAt)
        while (samples.size > most || samples.first().first < receivedAt - windowMs) samples.removeFirst()
        return samples.minOf { it.second }
    }
}

/**
 * Eases karaoke's position into a corrected anchor rather than jumping: when a new anchor (HQ's drift correction, or a
 * better clock offset) lands within [maxEaseMs] of what's on screen, the difference is taken up at [slew] of real time, so
 * the highlight runs a little faster or slower (never backwards) for a moment. A larger change (a seek, a new song, play
 * or pause) jumps. One per painter, called from the canvas's thread.
 */
class KaraokeSmoother(private val slew: Double = 0.25, private val maxEaseMs: Long = 1500) {
    private data class Key(val title: String, val durationMs: Long, val progressMs: Long, val anchorMs: Long, val playing: Boolean)

    private var key: Key? = null
    private var correction = 0.0
    private var lastNow = 0L
    private var lastShown = 0L

    fun position(b: Block.Lyrics, nowMs: Long): Long {
        val target = Karaoke.position(b, nowMs)
        val k = Key(b.title, b.durationMs, b.progressMs, b.anchorMs, b.playing)
        val prev = key
        if (k != prev) {
            val was = lastShown + if (prev?.playing == true) max(0L, nowMs - lastNow) else 0L
            val sameSong = prev != null && prev.title == k.title && prev.durationMs == k.durationMs
            correction = if (sameSong && prev!!.playing && b.playing && abs(was - target) <= maxEaseMs) (was - target).toDouble() else 0.0
            key = k
        } else if (correction != 0.0) {
            val step = max(0L, nowMs - lastNow) * slew
            correction = if (correction > 0) max(0.0, correction - step) else min(0.0, correction + step)
        }
        lastNow = nowMs
        var shown = max(0L, target + correction.toLong())
        if (b.durationMs > 0) shown = min(shown, b.durationMs)
        lastShown = shown
        return shown
    }
}

/**
 * Draws a lyrics block into a box, for one moment: large car-sized text, with nothing to scroll. The full view, whenever
 * karaoke is on: the current line bright with its current word (estimated) on a cyan wash, and up to two lines before and
 * after it, dimmed, as many as fit. There's no parked or driving gate: the operator's explicit decision (2026-11-26), as
 * the app's only user, that it's his choice when karaoke is on. With the block's [Block.Lyrics.linesOnly] (asked for
 * through the karaoke tool), the calmer view instead: the current line only, changing once a line, no word moving.
 * A long current line takes two rows and ends in an ellipsis; the others take one.
 */
class LyricsView(private val m: Measure, private val unit: Float) {
    private val gap = 10f * unit

    /** What a frame draws, and which line and word it shows. */
    data class Frame(val ops: List<Op>, val line: Int, val word: Int)

    fun frame(b: Block.Lyrics, pos: Long, width: Float, height: Float): Frame {
        if (width <= 0f || height <= 0f) return Frame(emptyList(), -1, -1)
        val ops = ArrayList<Op>()
        var h = height
        if (!b.playing && b.synced && b.lines.isNotEmpty()) {
            // paused: said at the bottom, in its own room
            val sh = m.lineHeight(Font.SMALL_BOLD)
            if (h - sh - 4f * unit >= m.lineHeight(Font.LYRIC)) {
                ops += centred("Paused", Font.SMALL_BOLD, Ink.MUTED, width, height - sh)
                h -= sh + 4f * unit
            }
        }
        if (!b.synced || b.lines.isEmpty()) return Frame(ops + still(b, width, h), -1, -1)

        val full = !b.linesOnly
        val idx = Karaoke.currentLine(b.lines, pos)
        val line = b.lines.getOrNull(idx)
        val word = if (full) Karaoke.currentWord(line, pos) else -1
        val text = line?.text?.takeIf { it.isNotBlank() } ?: "♪"
        val font = if (m.lineHeight(Font.LYRIC) <= h) Font.LYRIC else Font.BODY
        val lh = m.lineHeight(font)
        if (lh > h) return Frame(ops, idx, word)
        val rows = rows(Karaoke.words(text), font, width, if (lh * 2 <= h) 2 else 1)
        val curH = rows.size * lh
        var top = (h - curH) / 2

        if (full) {
            val sh = m.lineHeight(Font.LYRIC_SIDE)
            val each = min(2, floor(((h - curH) / 2) / (sh + gap)).toInt().coerceAtLeast(0))
            for (k in 1..each) {
                b.lines.getOrNull(idx - k)?.let { ops += centred(ellipsize(it.text.ifBlank { "♪" }, Font.LYRIC_SIDE, width), Font.LYRIC_SIDE, Ink.MUTED, width, top - k * (sh + gap)) }
                // before the first line, the first lines are what's next
                b.lines.getOrNull(idx + k)?.let { ops += centred(ellipsize(it.text.ifBlank { "♪" }, Font.LYRIC_SIDE, width), Font.LYRIC_SIDE, Ink.MUTED, width, top + curH + gap + (k - 1) * (sh + gap)) }
            }
        }

        // the current line, centred; in the full view its current word on a cyan wash
        var n = 0
        val space = m.width(" ", font)
        for (row in rows) {
            val rowW = row.sumOf { m.width(it, font).toDouble() }.toFloat() + space * (row.size - 1)
            var x = max(0f, (width - rowW) / 2)
            for (wd in row) {
                val ww = m.width(wd, font)
                val isNow = n == word && line != null
                if (isNow) ops += Op.Rect(Box(max(0f, x - 4f * unit), top, min(width, x + ww + 4f * unit), top + lh), Ink.CYAN_SOFT, null, 6f * unit)
                ops += Op.Text(x, top + m.ascent(font), wd, font, if (isNow) Ink.CYAN else Ink.TEXT)
                x += ww + space
                n++
            }
            top += lh
        }
        return Frame(ops, idx, word)
    }

    /** No synced lyrics: short plain lyrics, still, from the top, as many as fit; or the note, centred. */
    private fun still(b: Block.Lyrics, width: Float, height: Float): List<Op> {
        val ops = ArrayList<Op>()
        val note = b.note ?: if (b.lines.isEmpty()) "No synced lyrics" else null
        val nh = m.lineHeight(Font.SMALL)
        if (b.lines.isEmpty()) {
            val f = if (m.lineHeight(Font.HEADING) <= height) Font.HEADING else Font.SMALL
            if (m.lineHeight(f) <= height) ops += centred(ellipsize(note ?: "", f, width), f, Ink.MUTED, width, (height - m.lineHeight(f)) / 2)
            return ops
        }
        val lh = m.lineHeight(Font.BODY)
        val room = height - (if (note != null) nh + 4f * unit else 0f)
        val fit = max(0, floor(room / lh).toInt())
        val shown = b.lines.take(fit)
        shown.forEachIndexed { i, l -> ops += centred(ellipsize(l.text, Font.BODY, width), Font.BODY, Ink.TEXT, width, i * lh) }
        val say = when {
            shown.size < b.lines.size && note != null -> "$note · more on the phone when parked"
            shown.size < b.lines.size -> PanelLayout.MORE_WHEN_PARKED
            else -> note
        }
        if (say != null && nh <= height) ops += centred(ellipsize(say, Font.SMALL, width), Font.SMALL, if (shown.size < b.lines.size) Ink.AMBER else Ink.MUTED, width, height - nh)
        return ops
    }

    /** Words in rows of [width], [most] rows at most, the last ending in an ellipsis if words are left over. */
    private fun rows(words: List<String>, font: Font, width: Float, most: Int): List<List<String>> {
        val space = m.width(" ", font)
        val out = ArrayList<MutableList<String>>()
        var x = 0f
        for (raw in words) {
            val w0 = if (m.width(raw, font) > width) ellipsize(raw, font, width) else raw
            val ww = m.width(w0, font)
            if (out.isEmpty() || x + space + ww > width) {
                out += mutableListOf(w0)
                x = ww
            } else {
                out.last().add(w0)
                x += space + ww
            }
        }
        if (out.size <= most) return out
        val kept = out.take(most).map { it.toMutableList() }
        val last = kept.last()
        // the last row ends in an ellipsis, words dropped from its end until it fits
        while (last.size > 1 && m.width(last.joinToString(" ") + "…", font) > width) last.removeAt(last.size - 1)
        last[last.size - 1] = ellipsize(last.last() + "…", font, width)
        return kept
    }

    private fun ellipsize(text: String, font: Font, width: Float): String {
        if (m.width(text, font) <= width) return text
        var n = text.length
        while (n > 0 && m.width(text.take(n).trimEnd() + "…", font) > width) n--
        return if (n == 0) "" else text.take(n).trimEnd() + "…"
    }

    private fun centred(text: String, font: Font, ink: Ink, width: Float, top: Float): Op.Text =
        Op.Text(max(0f, (width - m.width(text, font)) / 2), top + m.ascent(font), text, font, ink)
}
