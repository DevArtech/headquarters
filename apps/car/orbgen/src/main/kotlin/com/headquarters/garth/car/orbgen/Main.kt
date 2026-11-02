package com.headquarters.garth.car.orbgen

import java.awt.BasicStroke
import java.awt.Color
import java.awt.Graphics2D
import java.awt.RadialGradientPaint
import java.awt.RenderingHints
import java.awt.geom.Ellipse2D
import java.awt.geom.Path2D
import java.awt.image.BufferedImage
import java.io.File
import javax.imageio.ImageIO
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.cos
import kotlin.math.floor
import kotlin.math.sin
import kotlin.random.Random

/**
 * Draws the six still orb images and the launcher icon, in the look of
 * apps/web/src/components/Orb2D.tsx. Each state also differs in shape, not just colour, so it reads
 * at a glance on any car screen. The drawing is seeded, so a re-run gives the same pictures.
 */

private const val TAU = 2 * PI
private const val R = 512.0

private enum class Bars { CALM, LEVEL, GAPPED, JITTER, VOICE, FLAT }

private class Look(
    val c: Color,
    val c2: Color,
    val energy: Double,
    val bars: Bars,
    val inward: Boolean = false,
    val sweep: Boolean = false,
    val boldFrame: Boolean = false,
    val ripples: Boolean = false,
    val halo: Boolean = false,
)

// Orb2D MODES and the styles.css variables: cyan idle, teal speaking, violet thinking, amber alert.
// Listening and transcribing aren't Orb2D modes; they follow the web mic button, which is cyan.
private val VOID = Color(3, 7, 14) // --bg
private val CYAN = Color(79, 209, 255)
private val TEAL = Color(46, 230, 197)
private val VIOLET = Color(155, 123, 255)
private val AMBER = Color(255, 181, 71)
private val RED = Color(255, 92, 122)
private val ICE = Color(140, 240, 255)
private val BLUE = Color(117, 166, 255) // halfway from cyan to violet

private val LOOKS = linkedMapOf(
    "idle" to Look(CYAN, TEAL, 0.22, Bars.CALM),
    "listening" to Look(CYAN, ICE, 0.85, Bars.LEVEL, inward = true),
    "transcribing" to Look(BLUE, VIOLET, 0.5, Bars.GAPPED),
    "thinking" to Look(VIOLET, CYAN, 0.55, Bars.JITTER, sweep = true, boldFrame = true),
    "speaking" to Look(TEAL, ICE, 1.0, Bars.VOICE, ripples = true),
    "error" to Look(AMBER, RED, 0.4, Bars.FLAT, halo = true),
)

private fun Color.a(alpha: Double) = Color(red, green, blue, (alpha.coerceIn(0.0, 1.0) * 255).toInt())

private fun Graphics2D.line(width: Double, color: Color, round: Boolean = true) {
    this.color = color
    stroke = BasicStroke(
        width.toFloat(),
        if (round) BasicStroke.CAP_ROUND else BasicStroke.CAP_BUTT,
        BasicStroke.JOIN_ROUND,
    )
}

private fun arcPath(r: Double, from: Double, to: Double) = Path2D.Double().apply {
    val steps = maxOf(2, ((to - from) * 40).toInt())
    moveTo(cos(from) * r, sin(from) * r)
    for (i in 1..steps) {
        val a = from + (to - from) * i / steps
        lineTo(cos(a) * r, sin(a) * r)
    }
}

/** A stroke with a soft glow: wide faint passes under the sharp line. */
private fun Graphics2D.glowArcs(r: Double, segments: List<Pair<Double, Double>>, width: Double, color: Color, alpha: Double) {
    for ((grow, faint) in listOf(26.0 to 0.06, 16.0 to 0.1, 8.0 to 0.16)) {
        line(width + grow, color.a(faint))
        segments.forEach { (s, e) -> draw(arcPath(r, s, e)) }
    }
    line(width, color.a(alpha))
    segments.forEach { (s, e) -> draw(arcPath(r, s, e)) }
}

private fun Graphics2D.ring(r: Double, width: Double, color: Color, dash: FloatArray? = null) {
    this.color = color
    stroke = if (dash == null) {
        BasicStroke(width.toFloat())
    } else {
        BasicStroke(width.toFloat(), BasicStroke.CAP_BUTT, BasicStroke.JOIN_ROUND, 10f, dash, 0f)
    }
    draw(Ellipse2D.Double(-r, -r, r * 2, r * 2))
}

private fun Graphics2D.polygon(sides: Int, r: Double, rotation: Double, width: Double, color: Color) {
    line(width, color)
    val path = Path2D.Double()
    for (i in 0 until sides) {
        val a = rotation + i.toDouble() / sides * TAU
        if (i == 0) path.moveTo(cos(a) * r, sin(a) * r) else path.lineTo(cos(a) * r, sin(a) * r)
    }
    path.closePath()
    draw(path)
}

private fun Graphics2D.radial(radius: Double, vararg stops: Pair<Float, Color>) {
    paint = RadialGradientPaint(
        0f, 0f, radius.toFloat(),
        stops.map { it.first }.toFloatArray(),
        stops.map { it.second }.toTypedArray(),
    )
    fill(Ellipse2D.Double(-radius, -radius, radius * 2, radius * 2))
}

private fun Graphics2D.bezel(look: Look) {
    val outer = R * 0.975
    val tiers = listOf(
        Triple({ i: Int -> i % 15 == 0 }, R * 0.06, 0.9 to 6.0),
        Triple({ i: Int -> i % 15 != 0 && i % 5 == 0 }, R * 0.035, 0.5 to 3.0),
        Triple({ i: Int -> i % 5 != 0 }, R * 0.016, 0.28 to 2.5),
    )
    for ((pick, length, style) in tiers) {
        line(style.second, look.c.a(style.first), round = false)
        val path = Path2D.Double()
        for (i in 0 until 180) {
            if (!pick(i)) continue
            val a = i / 180.0 * TAU
            path.moveTo(cos(a) * outer, sin(a) * outer)
            path.lineTo(cos(a) * (outer - length), sin(a) * (outer - length))
        }
        draw(path)
    }
    // the four small pointers on the rim
    color = look.c2.a(0.95)
    for (i in 0 until 4) {
        val a = i / 4.0 * TAU
        val n = R * 0.018
        fill(Path2D.Double().apply {
            moveTo(cos(a) * R * 0.995, sin(a) * R * 0.995)
            lineTo(cos(a) * R * 0.95 + sin(a) * n, sin(a) * R * 0.95 - cos(a) * n)
            lineTo(cos(a) * R * 0.95 - sin(a) * n, sin(a) * R * 0.95 + cos(a) * n)
            closePath()
        })
    }
}

/** The waveform ring, frozen. Its shape is the main thing that tells the states apart. */
private fun Graphics2D.waveform(look: Look, rnd: Random) {
    val bars = 96
    val inner = R * 0.5
    val base = Path2D.Double()
    val lit = Path2D.Double()
    for (i in 0 until bars) {
        val a = i.toDouble() / bars * TAU
        val n = sin(i * 0.47) * sin(i * 0.11 + 1) + 0.5 * sin(i * 1.3)
        val voice = 0.3 + 0.7 * abs(n)
        var amp: Double
        var isLit = false
        when (look.bars) {
            Bars.CALM -> amp = 0.1 + 0.12 * voice
            Bars.LEVEL -> {
                amp = 0.72
                isLit = i % 2 == 0
            }
            Bars.GAPPED -> {
                if (floor(i / 8.0).toInt() % 2 == 1) continue
                amp = 0.42
                isLit = true
            }
            Bars.JITTER -> {
                amp = 0.15 + 0.6 * rnd.nextDouble()
                isLit = a in 4.1..5.1
            }
            Bars.VOICE -> {
                amp = 0.25 + 1.05 * voice
                isLit = voice > 0.62
            }
            Bars.FLAT -> amp = 0.06
        }
        val length = R * (0.012 + amp * 0.14)
        val path = if (isLit) lit else base
        path.moveTo(cos(a) * inner, sin(a) * inner)
        path.lineTo(cos(a) * (inner + length), sin(a) * (inner + length))
    }
    line(7.0, look.c.a(0.5 + 0.35 * look.energy))
    draw(base)
    line(7.0, look.c2.a(0.95))
    draw(lit)
}

private fun Graphics2D.particles(look: Look, rnd: Random) {
    repeat(44) {
        val r = R * (0.4 + rnd.nextDouble() * 0.52)
        val a = rnd.nextDouble() * TAU
        val size = 2 + rnd.nextDouble() * 4
        color = (if (r > R * 0.7) look.c2 else look.c).a(0.6)
        fill(Ellipse2D.Double(cos(a) * r - size, sin(a) * r - size, size * 2, size * 2))
    }
}

private fun Graphics2D.orb(look: Look, seed: Int) {
    val rnd = Random(seed)
    val (c, c2) = look.c to look.c2

    color = VOID // an opaque disc, so the orb looks the same on a light or dark car theme
    fill(Ellipse2D.Double(-R, -R, R * 2, R * 2))
    val bloom = 0.22 + 0.25 * look.energy
    radial(R, 0f to c.a(bloom), 0.3f to c.a(0.3 * bloom), 1f to c.a(0.0))

    if (look.ripples) {
        for ((q, a) in listOf(0.88 to 0.5, 0.92 to 0.32, 0.96 to 0.2)) ring(R * q, 4.0, c.a(a))
    }
    if (look.sweep) {
        color = c2.a(0.2)
        fill(Path2D.Double().apply {
            append(arcPath(R * 0.84, 4.1, 5.1), false)
            append(arcPath(R * 0.32, 5.1, 4.1), true)
            closePath()
        })
    }
    bezel(look)

    glowArcs(
        R * 0.8,
        listOf(0.0 to 0.95, 1.25 to 1.55, 2.1 to 3.35, 3.85 to 4.05, 4.5 to 5.85),
        7.0, c, 0.85,
    )
    ring(R * 0.765, 3.0, c.a(0.5), floatArrayOf(4f, 13f))
    val spin = rnd.nextDouble() * TAU
    glowArcs(
        R * 0.725,
        listOf(spin to spin + 1.05, spin + PI to spin + PI + 1.05),
        10.0, c2, 0.55 + 0.4 * look.energy,
    )
    line(14.0, c.a(0.8), round = false)
    for ((s, e) in listOf(0.3 to 0.42, 1.9 to 2.02, 3.5 to 3.62, 5.1 to 5.22)) draw(arcPath(R * 0.69, s, e))

    particles(look, rnd)
    waveform(look, rnd)

    val frame = if (look.boldFrame) 7.0 else 3.5
    polygon(6, R * 0.4, 0.0, frame, c.a(if (look.boldFrame) 0.95 else 0.6))
    val triangles = c2.a(if (look.boldFrame) 0.75 else 0.45)
    polygon(3, R * 0.33, 0.3, frame * 0.8, triangles)
    polygon(3, R * 0.33, 0.3 + PI, frame * 0.8, triangles)

    if (look.inward) { // chevrons pointing in: the orb is taking sound in
        line(10.0, c2)
        for (i in 0 until 4) {
            val a = i / 4.0 * TAU + PI / 4
            draw(Path2D.Double().apply {
                moveTo(cos(a - 0.13) * R * 0.45, sin(a - 0.13) * R * 0.45)
                lineTo(cos(a) * R * 0.37, sin(a) * R * 0.37)
                lineTo(cos(a + 0.13) * R * 0.45, sin(a + 0.13) * R * 0.45)
            })
        }
    }

    val whitened = Color((c2.red + 255) / 2, (c2.green + 255) / 2, (c2.blue + 255) / 2)
    radial(
        R * 0.5,
        0f to Color(255, 255, 255, 250),
        0.22f to whitened.a(0.9),
        0.55f to c.a(0.45),
        1f to c.a(0.0),
    )
    for (i in 0 until 3) {
        line(4.0, Color.WHITE.a(0.5 - i * 0.1))
        val start = spin * (1.4 - i * 0.3) + i * 2
        draw(arcPath(R * (0.07 + i * 0.03), start, start + 1.6 + i * 0.4))
    }

    if (look.halo) {
        ring(R * 0.97, 26.0, c.a(0.22))
        ring(R * 0.97, 12.0, c.a(0.95))
    }
}

private fun render(look: Look, seed: Int, size: Int, out: File) {
    val image = BufferedImage(size, size, BufferedImage.TYPE_INT_ARGB)
    val g = image.createGraphics()
    g.setRenderingHint(RenderingHints.KEY_ANTIALIASING, RenderingHints.VALUE_ANTIALIAS_ON)
    g.setRenderingHint(RenderingHints.KEY_STROKE_CONTROL, RenderingHints.VALUE_STROKE_PURE)
    g.setRenderingHint(RenderingHints.KEY_RENDERING, RenderingHints.VALUE_RENDER_QUALITY)
    g.translate(size / 2.0, size / 2.0)
    g.scale(size / (R * 2), size / (R * 2))
    g.clip(Ellipse2D.Double(-R, -R, R * 2, R * 2))
    g.orb(look, seed)
    g.dispose()
    out.parentFile.mkdirs()
    check(ImageIO.write(image, "png", out)) { "No PNG writer" }
}

fun main(args: Array<String>) {
    val res = File(args.single())
    for ((name, look) in LOOKS) {
        // The pane image's bounding box is 480 x 480 dp; 720 px stays sharp at 1.5x on a car screen.
        render(look, name.hashCode(), 720, File(res, "drawable-nodpi/orb_$name.png"))
    }
    render(LOOKS.getValue("idle"), "idle".hashCode(), 192, File(res, "mipmap-xxxhdpi/ic_launcher.png"))
}
