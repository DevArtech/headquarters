package com.headquarters.garth.car

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Color
import android.os.Handler
import android.util.Log
import android.view.View
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import com.headquarters.garth.car.panels.Block
import com.headquarters.garth.car.panels.Font
import com.headquarters.garth.car.panels.HtmlText
import com.headquarters.garth.car.panels.Ink
import com.headquarters.garth.car.panels.Media
import com.headquarters.garth.car.panels.Panel
import com.headquarters.garth.car.voice.CarLinkApi
import com.headquarters.garth.car.voice.HqException
import java.io.ByteArrayInputStream
import kotlin.concurrent.thread
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/**
 * Pictures and html for the car's panels. An image is fetched over the app's own authenticated connection (GET
 * /api/car/image, which serves only what a car panel shows) and scaled down on the phone to what the screen can use. An
 * html block is rendered offscreen in a WebView with no network, into a bitmap; if that fails or takes too long, its first
 * lines are drawn as text instead, saying so.
 *
 * Its maps are read and written on the canvas's thread only: fetches and renders post back there.
 */
class PanelMedia(
    private val context: Context,
    private val api: () -> CarLinkApi?,
    private val canvasThread: Handler,
    private val main: Handler,
    private val fonts: () -> PanelFonts,
    /** Something arrived, on the canvas thread: lay out again and draw. */
    private val arrived: () -> Unit,
) : Media, PanelPictures {
    private val images = HashMap<String, Bitmap>()
    private val failed = HashSet<String>()
    private val loading = HashSet<String>()
    private val pages = HashMap<Pair<String, Int>, Bitmap>()
    private val rendering = HashSet<Pair<String, Int>>()
    private val renderer by lazy { HtmlRenderer(context, main) }

    override fun imageSize(source: String): Pair<Int, Int>? {
        images[source]?.let { return it.width to it.height }
        fetch(source)
        return null
    }

    override fun picture(source: String): Bitmap? = images[source] ?: run {
        fetch(source)
        null
    }

    override fun pictureFailed(source: String) = source in failed

    override fun htmlHeight(html: String, width: Float): Float? {
        val key = html to width.roundToInt()
        pages[key]?.let { return width * it.height / it.width }
        render(key)
        return null
    }

    override fun page(html: String, width: Float): Bitmap? = pages[html to width.roundToInt()]

    /** Forget what no panel shows any more, so pictures don't pile up over a drive. */
    fun keepOnly(panels: List<Panel>) {
        val blocks = panels.flatMap { it.blocks }
        val sources = (blocks.filterIsInstance<Block.Image>().map { it.source } + blocks.filterIsInstance<Block.Product>().map { it.source }).toSet()
        val htmls = blocks.filterIsInstance<Block.Html>().map { it.html }.toSet()
        images.keys.retainAll(sources)
        failed.retainAll(sources)
        pages.keys.retainAll { it.first in htmls }
    }

    private fun fetch(source: String) {
        if (source in images || source in failed || source in loading) return
        loading += source
        thread(name = "panel-image") {
            val bitmap = try {
                api()?.image(source)?.let { decode(it, MAX_IMAGE_WIDTH) }
            } catch (_: HqException) {
                null
            } catch (e: RuntimeException) {
                Log.w(TAG, "Couldn't read a panel's image", e)
                null
            }
            canvasThread.post {
                loading -= source
                if (bitmap != null) images[source] = bitmap else failed += source
                CarTrace.line(if (bitmap != null) "panel image ${bitmap.width}x${bitmap.height}" else "panel image unavailable")
                arrived()
            }
        }
    }

    private fun render(key: Pair<String, Int>) {
        if (key in pages || key in rendering) return
        rendering += key
        val unit = fonts().unit
        main.post {
            renderer.render(key.first, key.second, unit) { bitmap, why ->
                val result = bitmap ?: fallback(key.first, key.second, why)
                canvasThread.post {
                    rendering -= key
                    pages[key] = result
                    arrived()
                }
            }
        }
    }

    /** The html's first lines as text, with a note saying why, as a bitmap the size of what it shows. */
    private fun fallback(html: String, width: Int, why: String): Bitmap {
        val f = fonts()
        val u = f.unit
        val lines = HtmlText.firstLines(html).ifEmpty { listOf("(nothing to read in it)") }
        val note = "Shown as text: $why"
        val body = f.paint(Font.BODY)
        val small = f.paint(Font.SMALL)
        val wrapped = lines.flatMap { wrap(it, body, width - 24f * u) }
        val noteLines = wrap(note, small, width - 24f * u)
        val h = (12f * u + noteLines.size * f.lineHeight(Font.SMALL) + 8f * u + wrapped.size * f.lineHeight(Font.BODY) + 12f * u).roundToInt()
        val bmp = Bitmap.createBitmap(max(1, width), max(1, h), Bitmap.Config.ARGB_8888)
        val c = Canvas(bmp)
        c.drawColor(inkColour(Ink.CODE))
        var y = 12f * u
        small.color = inkColour(Ink.AMBER)
        for (l in noteLines) {
            c.drawText(l, 12f * u, y + f.ascent(Font.SMALL), small)
            y += f.lineHeight(Font.SMALL)
        }
        y += 8f * u
        body.color = inkColour(Ink.TEXT)
        for (l in wrapped) {
            c.drawText(l, 12f * u, y + f.ascent(Font.BODY), body)
            y += f.lineHeight(Font.BODY)
        }
        return bmp
    }

    private fun wrap(text: String, paint: android.graphics.Paint, width: Float): List<String> {
        val out = ArrayList<String>()
        var rest = text
        while (rest.isNotEmpty()) {
            var n = paint.breakText(rest, true, width, null).coerceAtLeast(1)
            if (n < rest.length) rest.lastIndexOf(' ', n).takeIf { it > 0 }?.let { n = it + 1 }
            out += rest.take(n).trimEnd()
            rest = rest.drop(n)
        }
        return out
    }

    companion object {
        private const val TAG = "GarthCar"
        private const val MAX_IMAGE_WIDTH = 1600

        /** Decoded at the largest power-of-two step down that still covers [maxWidth], then scaled to it. */
        fun decode(bytes: ByteArray, maxWidth: Int): Bitmap? {
            val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
            if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null
            var sample = 1
            while (bounds.outWidth / (sample * 2) >= maxWidth) sample *= 2
            val decoded = BitmapFactory.decodeStream(ByteArrayInputStream(bytes), null, BitmapFactory.Options().apply { inSampleSize = sample }) ?: return null
            if (decoded.width <= maxWidth) return decoded
            val h = (decoded.height.toLong() * maxWidth / decoded.width).toInt().coerceAtLeast(1)
            return Bitmap.createScaledBitmap(decoded, maxWidth, h, true).also { if (it !== decoded) decoded.recycle() }
        }
    }
}

/**
 * Renders html offscreen: a WebView never attached to a window, laid out to the panel's width, drawn into a bitmap once
 * the page has settled. No network at all: every request but the page itself is refused, and file and content access
 * are off. Scripts run, as in the web's sandboxed frame, but can reach nothing. Main thread only, one page at a time.
 */
@SuppressLint("SetJavaScriptEnabled")
class HtmlRenderer(private val context: Context, private val main: Handler) {
    private class Job(val html: String, val width: Int, val unit: Float, val done: (Bitmap?, String) -> Unit)

    private val queue = ArrayDeque<Job>()
    private var busy = false

    fun render(html: String, width: Int, unit: Float, done: (Bitmap?, String) -> Unit) {
        queue.addLast(Job(html, width, unit, done))
        if (!busy) next()
    }

    private fun next() {
        val job = queue.removeFirstOrNull() ?: run {
            busy = false
            return
        }
        busy = true
        val view = try {
            if (!slowDrawSet) {
                WebView.enableSlowWholeDocumentDraw() // the whole page draws, not just what a window would show
                slowDrawSet = true
            }
            WebView(context.applicationContext ?: context)
        } catch (e: RuntimeException) {
            Log.w("GarthCar", "No WebView for a panel's html", e)
            finish(job, null, null, "this phone's WebView couldn't be started.")
            return
        }
        var settled = false
        val timeout = Runnable { if (!settled) { settled = true; finish(job, view, null, "it took too long to draw.") } }
        view.settings.apply {
            javaScriptEnabled = true
            blockNetworkLoads = true
            blockNetworkImage = true
            allowFileAccess = false
            allowContentAccess = false
            domStorageEnabled = false
            useWideViewPort = false
            loadWithOverviewMode = false
            setGeolocationEnabled(false)
        }
        view.setBackgroundColor(Color.TRANSPARENT)
        view.setInitialScale((job.unit * 100).roundToInt().coerceAtLeast(1)) // a CSS pixel is about a pixel on the car screen
        view.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(v: WebView, request: WebResourceRequest): WebResourceResponse? =
                if (request.url.scheme == "data") null else WebResourceResponse("text/plain", "utf-8", 403, "No network", emptyMap(), ByteArrayInputStream(ByteArray(0)))

            override fun shouldOverrideUrlLoading(v: WebView, request: WebResourceRequest) = true

            override fun onPageFinished(v: WebView, url: String?) {
                main.postDelayed({
                    if (settled) return@postDelayed
                    settled = true
                    main.removeCallbacks(timeout)
                    val cssHeight = v.contentHeight
                    val h = min(MAX_HEIGHT, max(1, (cssHeight * job.unit).roundToInt()))
                    v.measure(View.MeasureSpec.makeMeasureSpec(job.width, View.MeasureSpec.EXACTLY), View.MeasureSpec.makeMeasureSpec(h, View.MeasureSpec.EXACTLY))
                    v.layout(0, 0, job.width, h)
                    val bmp = try {
                        Bitmap.createBitmap(job.width, h, Bitmap.Config.ARGB_8888).also { v.draw(Canvas(it)) }
                    } catch (e: RuntimeException) {
                        null
                    }
                    if (bmp == null || cssHeight <= 0 || blank(bmp)) finish(job, v, null, "this phone couldn't draw it offscreen.")
                    else finish(job, v, bmp, "")
                }, SETTLE_MILLIS)
            }
        }
        view.measure(View.MeasureSpec.makeMeasureSpec(job.width, View.MeasureSpec.EXACTLY), View.MeasureSpec.makeMeasureSpec(START_HEIGHT, View.MeasureSpec.EXACTLY))
        view.layout(0, 0, job.width, START_HEIGHT)
        main.postDelayed(timeout, TIMEOUT_MILLIS)
        view.loadDataWithBaseURL(null, document(job.html), "text/html", "utf-8", null)
    }

    private fun finish(job: Job, view: WebView?, bitmap: Bitmap?, why: String) {
        CarTrace.line(if (bitmap != null) "panel html drawn ${bitmap.width}x${bitmap.height}" else "panel html as text: $why")
        job.done(bitmap, why)
        view?.destroy()
        main.post { next() }
    }

    /** Every pixel see-through means nothing was drawn: an offscreen WebView that can't paint gives exactly that. */
    private fun blank(b: Bitmap): Boolean {
        val row = IntArray(b.width)
        for (y in 0 until b.height) {
            b.getPixels(row, 0, b.width, 0, y, b.width, 1)
            if (row.any { Color.alpha(it) != 0 }) return false
        }
        return true
    }

    /** As the web's sandboxed frame: dark, with HQ's colours as CSS variables, and a policy that refuses every fetch. */
    private fun document(html: String) = """<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; font-src data:">
<style>:root{--text:#dbe7f6;--muted:#869cb8;--line:rgba(99,179,237,.16);--cyan:#4fd1ff;--teal:#2ee6c5;--amber:#ffb547;--red:#ff5c7a;--violet:#9b7bff;--mono:monospace;--display:sans-serif}
html,body{margin:0;background:transparent;color:var(--text);font:16px/1.45 sans-serif}</style></head><body>$html</body></html>"""

    private companion object {
        var slowDrawSet = false
        const val START_HEIGHT = 200
        const val MAX_HEIGHT = 4000
        const val SETTLE_MILLIS = 400L
        const val TIMEOUT_MILLIS = 6_000L
    }
}
