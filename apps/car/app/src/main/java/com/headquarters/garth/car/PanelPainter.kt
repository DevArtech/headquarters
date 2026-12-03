package com.headquarters.garth.car

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.DashPathEffect
import android.graphics.Paint
import android.graphics.Path
import android.graphics.RectF
import android.graphics.Typeface
import androidx.annotation.ColorInt
import com.headquarters.garth.car.panels.Box
import com.headquarters.garth.car.panels.Font
import com.headquarters.garth.car.panels.Ink
import com.headquarters.garth.car.panels.KaraokeSmoother
import com.headquarters.garth.car.panels.LyricsView
import com.headquarters.garth.car.panels.Measure
import com.headquarters.garth.car.panels.Op
import com.headquarters.garth.car.panels.PanelFrame
import com.headquarters.garth.car.panels.PanelLayout
import com.headquarters.garth.car.panels.Scene
import kotlin.math.max
import kotlin.math.min

/** HQ's type, at car sizes: [unit] is about one pixel on the operator's 800 by 405 screen. */
class PanelFonts(val unit: Float) : Measure {
    private val sans = Typeface.create(Typeface.SANS_SERIF, Typeface.NORMAL)
    private val bold = Typeface.create(Typeface.SANS_SERIF, Typeface.BOLD)
    private val mono = Typeface.MONOSPACE

    private val paints = Font.entries.associateWith { f ->
        Paint(Paint.ANTI_ALIAS_FLAG or Paint.SUBPIXEL_TEXT_FLAG).apply {
            typeface = when (f) {
                Font.BODY, Font.SMALL -> sans
                Font.MONO -> mono
                else -> bold
            }
            textSize = unit * when (f) {
                Font.BODY, Font.BOLD -> 21f
                Font.MONO -> 18f
                Font.HEADING -> 26f
                Font.TITLE -> 22f
                Font.SMALL, Font.SMALL_BOLD -> 16f
                Font.STAT -> 30f
                Font.LYRIC -> 32f
                Font.LYRIC_SIDE -> 22f
            }
            if (f == Font.SMALL_BOLD || f == Font.TITLE) letterSpacing = 0.04f
        }
    }
    private val metrics = paints.mapValues { it.value.fontMetrics }

    fun paint(font: Font): Paint = paints.getValue(font)

    override fun width(text: String, font: Font) = paints.getValue(font).measureText(text)
    override fun lineHeight(font: Font) = paints.getValue(font).textSize * 1.32f

    override fun ascent(font: Font): Float {
        val fm = metrics.getValue(font)
        val glyphs = fm.descent - fm.ascent
        return -fm.ascent + (lineHeight(font) - glyphs) / 2
    }
}

/** HQ's palette, from apps/web/src/styles.css, a little brighter where the car's glare needs it. */
@ColorInt
fun inkColour(ink: Ink): Int = when (ink) {
    Ink.TEXT -> Color.rgb(0xDB, 0xE7, 0xF6)
    Ink.MUTED -> Color.rgb(0x86, 0x9C, 0xB8)
    Ink.CYAN -> Color.rgb(0x4F, 0xD1, 0xFF)
    Ink.TEAL -> Color.rgb(0x2E, 0xE6, 0xC5)
    Ink.AMBER -> Color.rgb(0xFF, 0xB5, 0x47)
    Ink.RED -> Color.rgb(0xFF, 0x5C, 0x7A)
    Ink.VIOLET -> Color.rgb(0x9B, 0x7B, 0xFF)
    Ink.LINE -> Color.argb(46, 99, 179, 237)
    Ink.LINE_STRONG -> Color.argb(107, 99, 179, 237)
    Ink.GLASS -> Color.argb(22, 99, 179, 237)
    Ink.CODE -> Color.argb(150, 0, 0, 0)
    Ink.BUTTON -> Color.argb(40, 79, 209, 255)
    Ink.CYAN_SOFT -> Color.argb(31, 0x4F, 0xD1, 0xFF)
    Ink.TEAL_SOFT -> Color.argb(31, 0x2E, 0xE6, 0xC5)
    Ink.AMBER_SOFT -> Color.argb(31, 0xFF, 0xB5, 0x47)
    Ink.RED_SOFT -> Color.argb(31, 0xFF, 0x5C, 0x7A)
    Ink.VIOLET_SOFT -> Color.argb(31, 0x9B, 0x7B, 0xFF)
}

/** What the painter needs that only arrives later: a fetched picture, an html block's rendering. Null while it's on its way. */
interface PanelPictures {
    fun picture(source: String): Bitmap?
    fun pictureFailed(source: String): Boolean
    fun page(html: String, width: Float): Bitmap?
}

/**
 * Draws a [Scene]'s panel onto the car screen: dark glass, cyan accents, as the web's panels. The content was laid out to
 * fit the panel's viewport, so all of it is drawn, with nothing to scroll.
 */
class PanelPainter(
    private val fonts: PanelFonts,
    private val pictures: PanelPictures,
    private val clock: () -> Long = System::currentTimeMillis,
) {
    private val u = fonts.unit
    private val lyrics = LyricsView(fonts, fonts.unit)
    private val lyricsPosition = KaraokeSmoother()
    private val fill = Paint(Paint.ANTI_ALIAS_FLAG)
    private val stroke = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.STROKE }
    private val bitmapPaint = Paint(Paint.FILTER_BITMAP_FLAG or Paint.ANTI_ALIAS_FLAG)

    fun paint(canvas: Canvas, scene: Scene) {
        scene.frame?.let { frame(canvas, it, scene.areas.narrow) }
        val chip = scene.chip ?: return
        rect(canvas, chip, Color.argb(235, 6, 12, 22), inkColour(Ink.CYAN), chip.height / 2, 2f * u)
        val p = fonts.paint(Font.BOLD)
        p.color = inkColour(Ink.CYAN)
        val text = scene.chipText.orEmpty()
        canvas.drawText(text, chip.l + (chip.width - p.measureText(text)) / 2, chip.t + (chip.height - fonts.lineHeight(Font.BOLD)) / 2 + fonts.ascent(Font.BOLD), p)
    }

    private fun frame(canvas: Canvas, f: PanelFrame, narrow: Boolean) {
        val r = 14f * u
        // over the orb on a narrow screen, so nearly opaque there; beside it, glass
        rect(canvas, f.box, if (narrow) Color.argb(242, 4, 9, 17) else Color.argb(224, 6, 12, 22), inkColour(Ink.LINE_STRONG), r, 1.5f * u)
        // a cyan HUD edge along the top, as the web's panel heads have
        fill.color = inkColour(Ink.CYAN)
        canvas.drawRoundRect(RectF(f.box.l + r, f.box.t, f.box.r - r, f.box.t + 2.5f * u), u, u, fill)

        var ty = f.header.t + (f.header.height - f.titleLines.sumOf { it.height.toDouble() }.toFloat()) / 2
        for (line in f.titleLines) {
            for ((px, span) in line.pieces) {
                val p = fonts.paint(span.font)
                // amber when it's the line saying what was left off, as that line is everywhere else
                p.color = inkColour(if (f.titleIsNote) Ink.AMBER else Ink.TEXT)
                canvas.drawText(span.text, f.box.l + 14f * u + px, ty + line.ascent, p)
            }
            ty += line.height
        }
        control(canvas, f.hide, "✕")
        f.previous?.let { control(canvas, it, "‹", enabled = f.page > 0) }
        f.next?.let { control(canvas, it, "›", enabled = f.page < f.pages - 1) }
        f.pageText?.let { text ->
            val p = fonts.paint(Font.SMALL_BOLD)
            p.color = inkColour(Ink.MUTED)
            val left = f.previous!!.r
            val room = f.next!!.l - left
            canvas.drawText(text, left + (room - p.measureText(text)) / 2, f.header.t + (f.header.height - fonts.lineHeight(Font.SMALL_BOLD)) / 2 + fonts.ascent(Font.SMALL_BOLD), p)
        }
        stroke.color = inkColour(Ink.LINE)
        stroke.strokeWidth = 1f
        stroke.pathEffect = null
        canvas.drawLine(f.box.l + 10f * u, f.header.b, f.box.r - 10f * u, f.header.b, stroke)

        // the content is laid out to fit the viewport (PanelLayout.fitted); the clip is only a backstop
        val v = f.viewport
        canvas.save()
        canvas.clipRect(v.l, v.t - 4f * u, v.r, v.b)
        canvas.translate(v.l, v.t)
        for (op in f.laid.ops) draw(canvas, op)
        canvas.restore()
    }

    private fun control(canvas: Canvas, box: Box, glyph: String, enabled: Boolean = true) {
        val inset = box.inset(7f * u)
        rect(canvas, inset, inkColour(Ink.GLASS), inkColour(if (enabled) Ink.LINE_STRONG else Ink.LINE), 8f * u, 1.5f * u)
        val p = fonts.paint(Font.HEADING)
        p.color = inkColour(if (enabled) Ink.CYAN else Ink.MUTED)
        val w = p.measureText(glyph)
        val fm = p.fontMetrics
        canvas.drawText(glyph, inset.l + (inset.width - w) / 2, inset.t + inset.height / 2 - (fm.ascent + fm.descent) / 2, p)
    }

    private fun draw(canvas: Canvas, op: Op) {
        when (op) {
            is Op.Text -> {
                val p = fonts.paint(op.font)
                p.color = inkColour(op.ink)
                val size = p.textSize
                if (op.scale != 1f) p.textSize = size * op.scale
                canvas.drawText(op.text, op.x, op.baseline, p)
                p.textSize = size
            }
            is Op.Rect -> {
                op.fill?.let {
                    fill.color = inkColour(it)
                    canvas.drawRoundRect(RectF(op.box.l, op.box.t, op.box.r, op.box.b), op.radius, op.radius, fill)
                }
                op.stroke?.let {
                    stroke.color = inkColour(it)
                    stroke.strokeWidth = op.strokeWidth * u
                    stroke.pathEffect = if (op.dashed) DashPathEffect(floatArrayOf(8f * u, 6f * u), 0f) else null
                    // inside the box, so an outline flush with the viewport's edge isn't clipped
                    val s = strokeBounds(op.box, stroke.strokeWidth)
                    canvas.drawRoundRect(RectF(s.l, s.t, s.r, s.b), op.radius, op.radius, stroke)
                    stroke.pathEffect = null
                }
            }
            is Op.Line -> {
                stroke.color = inkColour(op.ink)
                stroke.strokeWidth = op.width
                canvas.drawLine(op.x1, op.y1, op.x2, op.y2, stroke)
            }
            is Op.Poly -> {
                val path = Path()
                op.points.forEachIndexed { i, (x, y) -> if (i == 0) path.moveTo(x, y) else path.lineTo(x, y) }
                stroke.color = inkColour(op.ink)
                stroke.strokeWidth = op.width
                stroke.strokeJoin = Paint.Join.ROUND
                stroke.strokeCap = Paint.Cap.ROUND
                canvas.drawPath(path, stroke)
            }
            is Op.Dot -> {
                if (op.filled) {
                    fill.color = inkColour(op.ink)
                    canvas.drawCircle(op.x, op.y, op.radius, fill)
                } else {
                    stroke.color = inkColour(op.ink)
                    stroke.strokeWidth = 2f * u
                    canvas.drawCircle(op.x, op.y, op.radius - u, stroke)
                }
            }
            is Op.Picture -> {
                val bmp = pictures.picture(op.source)
                if (bmp != null) {
                    canvas.save()
                    val path = Path().apply { addRoundRect(RectF(op.box.l, op.box.t, op.box.r, op.box.b), 8f * u, 8f * u, Path.Direction.CW) }
                    canvas.clipPath(path)
                    canvas.drawBitmap(bmp, null, RectF(op.box.l, op.box.t, op.box.r, op.box.b), bitmapPaint)
                    canvas.restore()
                } else {
                    placeholder(canvas, op.box, if (pictures.pictureFailed(op.source)) "Image unavailable" else "Loading image…")
                }
            }
            is Op.Lyrics -> {
                // worked out at each frame from the anchor by the phone's clock (LyricsView), so HQ needn't send every line;
                // eased into a corrected anchor rather than jumping (KaraokeSmoother)
                val f = lyrics.frame(op.block, lyricsPosition.position(op.block, clock()), op.box.width, op.box.height)
                canvas.save()
                canvas.translate(op.box.l, op.box.t)
                for (inner in f.ops) draw(canvas, inner)
                canvas.restore()
            }
            is Op.Page -> {
                val bmp = pictures.page(op.html, op.box.width)
                if (bmp != null) {
                    val s = htmlScale(op.box.width, op.box.height, bmp.width, bmp.height)
                    canvas.save()
                    canvas.clipRect(op.box.l, op.box.t, op.box.r, op.box.b)
                    canvas.drawBitmap(bmp, null, RectF(op.box.l, op.box.t, op.box.l + bmp.width * s, op.box.t + bmp.height * s), bitmapPaint)
                    canvas.restore()
                } else {
                    placeholder(canvas, op.box, "Drawing…")
                }
            }
        }
    }

    companion object {
        /**
         * Where to draw an outline [width] thick so all of it, which Android centres on the path, stays inside [box]:
         * the box inset by half the width. A button or card flush with the viewport's edge then keeps its whole outline.
         */
        fun strokeBounds(box: Box, width: Float): Box = box.inset(min(width / 2, min(box.width, box.height) / 2))

        /**
         * How much to scale an html rendering [bw] by [bh] to draw it in a box [w] by [h]: fitted to the width, then
         * smaller to fit the height at its own shape, but never with its text below [PanelLayout.MIN_TEXT_SCALE] of its
         * size at the box's width. Past that it stays at the floor and its top is shown, cropped to the box; the layout
         * puts the line saying there's more under it.
         */
        fun htmlScale(w: Float, h: Float, bw: Int, bh: Int): Float {
            if (bw <= 0 || bh <= 0 || w <= 0f) return 1f
            val toWidth = w / bw
            val toHeight = if (h <= 0f) 0f else h / (bh * toWidth)
            return toWidth * toHeight.coerceIn(PanelLayout.MIN_TEXT_SCALE, 1f)
        }
    }

    private fun placeholder(canvas: Canvas, box: Box, text: String) {
        rect(canvas, box, inkColour(Ink.GLASS), inkColour(Ink.LINE), 8f * u, 1.5f * u)
        val p = fonts.paint(Font.SMALL)
        p.color = inkColour(Ink.MUTED)
        canvas.drawText(text, box.l + (box.width - p.measureText(text)) / 2, box.t + box.height / 2 + fonts.ascent(Font.SMALL) / 2, p)
    }

    private fun rect(canvas: Canvas, box: Box, @ColorInt fillColour: Int, @ColorInt strokeColour: Int, radius: Float, width: Float) {
        val r = RectF(box.l, box.t, box.r, box.b)
        fill.color = fillColour
        canvas.drawRoundRect(r, radius, radius, fill)
        stroke.color = strokeColour
        stroke.strokeWidth = width
        stroke.pathEffect = null
        val s = strokeBounds(box, width)
        canvas.drawRoundRect(RectF(s.l, s.t, s.r, s.b), radius, radius, stroke)
    }
}
