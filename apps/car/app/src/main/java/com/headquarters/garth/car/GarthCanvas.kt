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
import android.util.Log
import android.view.Surface
import androidx.annotation.ColorInt
import androidx.car.app.SurfaceCallback
import androidx.car.app.SurfaceContainer
import com.headquarters.garth.car.voice.VoiceState
import kotlin.math.max
import kotlin.math.min

/**
 * The whole car screen, drawn by us: the real 3D orb, recorded from the web UI at slow speed (tools/orb-frames.mjs),
 * played as a loop at [FRAME_MILLIS]; the state beneath it; HUD brackets in the corners. A tap anywhere is the same as
 * the Talk button.
 *
 * The operator chose this slow motion knowing Android Auto's guidelines forbid animation while driving, and Google
 * reserves this surface for map content, so this build is for private use and wouldn't pass public review.
 */
class GarthCanvas(
    private val context: Context,
    private val onTap: () -> Unit,
) : SurfaceCallback {
    @Volatile private var surface: Surface? = null
    @Volatile private var width = 0
    @Volatile private var height = 0
    @Volatile private var visible: Rect? = null
    @Volatile private var state = VoiceState.IDLE

    // drawing has a thread of its own, so decoding frames never delays the Talk button
    private val thread = HandlerThread("garth-canvas").apply { start() }
    private val handler = Handler(thread.looper)
    private var frame = 0
    private var reuse: Bitmap? = null
    private val tick = object : Runnable {
        override fun run() {
            draw()
            frame++
            if (surface != null) handler.postDelayed(this, FRAME_MILLIS)
        }
    }

    fun show(state: VoiceState) {
        this.state = state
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
        Log.i(TAG, "surface available: ${width}x$height at ${container.dpi} dpi, valid ${surface?.isValid}")
        start()
    }

    override fun onSurfaceDestroyed(container: SurfaceContainer) {
        surface = null
        Log.i(TAG, "surface destroyed")
    }

    override fun onVisibleAreaChanged(area: Rect) {
        visible = Rect(area)
        Log.i(TAG, "visible area: $area")
    }

    override fun onStableAreaChanged(area: Rect) = Unit

    override fun onClick(x: Float, y: Float) = onTap()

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
            paint(canvas)
        } finally {
            target.unlockCanvasAndPost(canvas)
        }
    }

    private fun paint(canvas: Canvas) {
        val w = width.toFloat()
        val h = height.toFloat()
        val tone = toneOf(state)
        // The host's visible area leaves a strip across the top for the button, but the button sits in the corner, and
        // a centred orb is far narrower than the screen: so it takes the full height, keeping only the visible area's sides.
        val sides = visible?.takeIf { !it.isEmpty } ?: Rect(0, 0, width, height)
        val area = Rect(sides.left, 0, sides.right, height)
        val unit = min(area.width(), area.height()).toFloat()
        val wordSize = unit * 0.075f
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

        val brackets = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            color = tone
            style = Paint.Style.STROKE
            strokeWidth = max(2f, unit * 0.008f)
            strokeCap = Paint.Cap.ROUND
        }
        val inset = unit * 0.035f
        val arm = unit * 0.1f
        canvas.drawPath(
            Path().apply {
                moveTo(w - inset - arm, inset); lineTo(w - inset, inset); lineTo(w - inset, inset + arm)
                moveTo(inset, h - inset - arm); lineTo(inset, h - inset); lineTo(inset + arm, h - inset)
            },
            brackets,
        )

        val half = orbSize / 2
        orb(state)?.let { canvas.drawBitmap(it, null, RectF(cx - half, cy - half, cx + half, cy + half), Paint(Paint.FILTER_BITMAP_FLAG)) }

        val word = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            color = tone
            textSize = wordSize
            textAlign = Paint.Align.CENTER
            typeface = Typeface.create(Typeface.SANS_SERIF, Typeface.BOLD)
            letterSpacing = 0.16f
        }
        canvas.drawText(context.getString(wordFor(state)), cx, top + orbSize + gap + wordSize * 0.8f, word)
    }

    private companion object {
        const val TAG = "GarthCar"
        const val LOOP_FRAMES = 80
        const val FRAME_MILLIS = 100L
        val BACKGROUND = Color.rgb(3, 7, 14)

        @ColorInt
        fun withAlpha(@ColorInt color: Int, alpha: Float) =
            Color.argb((alpha * 255).toInt(), Color.red(color), Color.green(color), Color.blue(color))
    }
}
