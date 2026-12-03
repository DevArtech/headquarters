package com.headquarters.garth.car

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Path
import android.graphics.RadialGradient
import android.graphics.Rect
import android.graphics.RectF
import android.graphics.Shader
import android.graphics.Typeface
import android.os.Handler
import android.os.HandlerThread
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import android.view.Surface
import androidx.annotation.ColorInt
import androidx.car.app.SurfaceCallback
import androidx.car.app.SurfaceContainer
import com.headquarters.garth.car.panels.Box
import com.headquarters.garth.car.panels.Panel
import com.headquarters.garth.car.panels.PanelDeck
import com.headquarters.garth.car.panels.Scene
import com.headquarters.garth.car.panels.SceneBuilder
import com.headquarters.garth.car.panels.TapOutcome
import com.headquarters.garth.car.voice.CarLinkApi
import com.headquarters.garth.car.voice.VoiceState
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min

/**
 * The whole car screen, drawn by us: the real 3D orb, recorded from the web UI at slow speed (tools/orb-frames.mjs),
 * played as a loop at [FRAME_MILLIS]; the state beneath it; HUD brackets in the corners; and G.A.R.T.H.'s panels, every
 * fitted to the screen, beside the orb or over it on a narrow screen (core/.../panels). A tap on a panel's button sends its
 * words; a tap anywhere off the panel is the same as the Talk button. A sideways drag or fling pages. Nothing scrolls: the
 * operator asked that a panel always fit, because scrolling while driving is dangerous, so a panel is squeezed to the
 * screen and says when something was left off.
 *
 * The operator chose this slow motion knowing Android Auto's guidelines forbid animation while driving, and Google
 * reserves this surface for map content, so this build is for private use and wouldn't pass public review.
 */
class GarthCanvas(
    private val context: Context,
    private val onTap: () -> Unit,
    private val onVisibleWidth: (width: Int) -> Unit = {},
    /** A panel's button: its words, as the operator's message. Called on the main thread. */
    private val onSay: (String) -> Unit = {},
    api: () -> CarLinkApi? = { null },
) : SurfaceCallback {
    @Volatile private var surface: Surface? = null
    @Volatile private var width = 0
    @Volatile private var height = 0
    @Volatile private var visible: Rect? = null
    @Volatile private var state = VoiceState.IDLE

    // drawing has a thread of its own, so decoding frames never delays the Talk button. The panels live there too.
    private val thread = HandlerThread("garth-canvas").apply { start() }
    private val handler = Handler(thread.looper)
    private val main = Handler(Looper.getMainLooper())
    private var frame = 0
    private var reuse: Bitmap? = null
    private val tick = object : Runnable {
        override fun run() {
            draw()
            frame++
            if (surface != null) handler.postDelayed(this, FRAME_MILLIS)
        }
    }

    private val deck = PanelDeck()
    private var fonts = PanelFonts(1f)
    private val media: PanelMedia = PanelMedia(context, api, handler, main, { fonts }) {
        builder.mediaVersion++
        draw()
    }
    private var builder: SceneBuilder = SceneBuilder(fonts, fonts.unit, media)
    private var painter: PanelPainter = PanelPainter(fonts, media)
    private var scene: Scene? = null
    private var swipe = 0f
    private var scrollTracedAt = 0L

    fun show(state: VoiceState) {
        this.state = state
    }

    /** The Car channel's panels, newest first, as HQ last sent them. */
    fun showPanels(panels: List<Panel>) = handler.post {
        val before = deck.panels.size
        deck.update(panels)
        media.keepOnly(panels)
        if (panels.size != before) CarTrace.line("panels: ${panels.size}")
        draw()
    }

    private fun start() {
        handler.removeCallbacks(tick)
        handler.post(tick)
    }

    fun close() {
        surface = null
        thread.quitSafely()
    }

    override fun onSurfaceAvailable(container: SurfaceContainer) {
        surface = container.surface
        width = container.width
        height = container.height
        CarTrace.line("surface available: ${width}x$height at ${container.dpi} dpi, valid ${surface?.isValid}")
        start()
    }

    override fun onSurfaceDestroyed(container: SurfaceContainer) {
        surface = null
        CarTrace.line("surface destroyed")
    }

    override fun onVisibleAreaChanged(area: Rect) {
        visible = Rect(area)
        CarTrace.line("visible area: ${area.width()}x${area.height()} at ${area.left},${area.top}")
        onVisibleWidth(area.width())
        handler.post { draw() }
    }

    override fun onStableAreaChanged(area: Rect) =
        CarTrace.line("stable area: ${area.width()}x${area.height()} at ${area.left},${area.top}")

    override fun onClick(x: Float, y: Float) {
        CarTrace.line("click at ${x.toInt()},${y.toInt()}")
        handler.post {
            when (val outcome = scene?.tap(x, y, deck) ?: TapOutcome.Talk) {
                TapOutcome.Talk -> main.post(onTap)
                is TapOutcome.Say -> {
                    CarTrace.line("tap on a panel button")
                    main.post { onSay(outcome.text) }
                }
                TapOutcome.Handled -> CarTrace.line("tap on the panel")
            }
            draw()
        }
    }

    /** A drag: sideways, far enough, turns the page. Up or down does nothing, since a panel always fits. */
    override fun onScroll(distanceX: Float, distanceY: Float) {
        handler.post {
            scene?.frame ?: return@post
            val now = SystemClock.uptimeMillis()
            if (now - scrollTracedAt > 5_000) CarTrace.line("drag on the panel")
            scrollTracedAt = now
            if (abs(distanceY) >= abs(distanceX)) {
                swipe = 0f
            } else {
                swipe += distanceX
                if (abs(swipe) > PAGE_SWIPE * fonts.unit) {
                    if (swipe > 0) deck.next() else deck.previous()
                    swipe = 0f
                }
            }
            draw()
        }
    }

    override fun onFling(velocityX: Float, velocityY: Float) {
        handler.post {
            scene?.frame ?: return@post
            swipe = 0f
            if (abs(velocityX) > abs(velocityY) * 1.5f && abs(velocityX) > PAGE_FLING) {
                if (velocityX < 0) deck.next() else deck.previous()
                draw()
            }
        }
    }

    /** This state's picture for this tick, decoded from the APK's assets into the last frame's memory. */
    private fun orb(state: VoiceState): Bitmap? {
        val name = "orb/${loopFor(state)}/%03d.webp".format(frame % LOOP_FRAMES)
        return try {
            context.assets.open(name).use { input ->
                val options = BitmapFactory.Options().apply {
                    inMutable = true
                    inBitmap = reuse
                }
                BitmapFactory.decodeStream(input, null, options)?.also { reuse = it }
            }
        } catch (e: java.io.IOException) {
            Log.w(TAG, "No orb frame $name", e)
            null
        }
    }

    private fun draw() {
        val target = surface?.takeIf { it.isValid } ?: return
        val canvas = try {
            target.lockCanvas(null)
        } catch (e: RuntimeException) {
            Log.w(TAG, "Couldn't draw on the car screen", e)
            return
        }
        try {
            paint(canvas, width, height)
        } finally {
            target.unlockCanvasAndPost(canvas)
        }
    }

    /** Type in proportion to the screen: about one pixel a unit on the operator's 405-high screen. */
    private fun sizeFor(visibleHeight: Int) {
        val unit = (visibleHeight / 400f).coerceIn(0.75f, 3f)
        if (abs(unit - fonts.unit) < 0.01f) return
        fonts = PanelFonts(unit)
        builder = SceneBuilder(fonts, unit, media)
        painter = PanelPainter(fonts, media)
    }

    /** Draws a whole frame. Separate from the surface so a test can draw it into a bitmap. */
    fun paint(canvas: Canvas, w0: Int, h0: Int, at: Rect? = visible) {
        val w = w0.toFloat()
        val h = h0.toFloat()
        val tone = toneOf(state)
        val sides = at?.takeIf { !it.isEmpty } ?: Rect(0, 0, w0, h0)
        sizeFor(sides.height())
        val built = builder.build(w0, h0, Box(sides.left.toFloat(), sides.top.toFloat(), sides.right.toFloat(), sides.bottom.toFloat()), deck)
        scene = built
        // The host's visible area leaves a strip across the top for the button, but the button sits in the corner, and
        // a centred orb is far narrower than the screen: so it takes the full height, keeping only the visible area's sides.
        val o = built.areas.orb
        val area = Rect(o.l.toInt(), o.t.toInt(), o.r.toInt(), o.b.toInt())
        val unit = min(area.width(), area.height()).toFloat()
        val wordSize = min(unit * 0.075f, 30f * fonts.unit)
        val gap = unit * 0.045f
        val margin = unit * 0.04f
        val orbSize = min(area.width().toFloat() - margin * 2, area.height() - margin * 2 - wordSize - gap)
        val cx = area.exactCenterX()
        val top = area.top + (area.height() - orbSize - gap - wordSize) / 2
        val cy = top + orbSize / 2

        canvas.drawColor(BACKGROUND)
        val wash = Paint().apply {
            shader = RadialGradient(cx, cy, max(w, h) * 0.6f, withAlpha(tone, 0.2f), Color.TRANSPARENT, Shader.TileMode.CLAMP)
        }
        canvas.drawRect(0f, 0f, w, h, wash)

        val hud = min(sides.width(), h0).toFloat() // as before the panels came, whatever the orb's share now
        val brackets = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            color = tone
            style = Paint.Style.STROKE
            strokeWidth = max(2f, hud * 0.008f)
            strokeCap = Paint.Cap.ROUND
        }
        val inset = hud * 0.035f
        val arm = hud * 0.1f
        canvas.drawPath(
            Path().apply {
                moveTo(w - inset - arm, inset); lineTo(w - inset, inset); lineTo(w - inset, inset + arm)
                moveTo(inset, h - inset - arm); lineTo(inset, h - inset); lineTo(inset + arm, h - inset)
            },
            brackets,
        )

        val half = orbSize / 2
        if (orbSize > 0) orb(state)?.let { canvas.drawBitmap(it, null, RectF(cx - half, cy - half, cx + half, cy + half), Paint(Paint.FILTER_BITMAP_FLAG)) }

        val word = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            color = tone
            textSize = wordSize
            textAlign = Paint.Align.CENTER
            typeface = Typeface.create(Typeface.SANS_SERIF, Typeface.BOLD)
            letterSpacing = 0.16f
        }
        canvas.drawText(context.getString(wordFor(state)), cx, top + orbSize + gap + wordSize * 0.8f, word)

        painter.paint(canvas, built)
    }

    /** For a test drawing frames off the car: the panels now, without the canvas thread. */
    internal fun panelsNow(panels: List<Panel>, setState: VoiceState = state) {
        deck.update(panels)
        state = setState
    }

    /** The canvas thread, for a test to wait on what's been posted to it. */
    internal val canvasLooper: Looper get() = thread.looper

    /** For a test: the panel as last drawn. */
    internal val frameNow get() = scene?.frame

    private companion object {
        const val TAG = "GarthCar"
        const val LOOP_FRAMES = 80
        const val FRAME_MILLIS = 100L
        const val PAGE_SWIPE = 90f
        const val PAGE_FLING = 900f
        val BACKGROUND = Color.rgb(3, 7, 14)

        @ColorInt
        fun withAlpha(@ColorInt color: Int, alpha: Float) =
            Color.argb((alpha * 255).toInt(), Color.red(color), Color.green(color), Color.blue(color))
    }
}
