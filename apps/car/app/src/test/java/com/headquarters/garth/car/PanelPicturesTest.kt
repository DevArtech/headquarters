package com.headquarters.garth.car

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.LinearGradient
import android.graphics.Paint
import android.graphics.Rect
import android.graphics.Shader
import android.os.Looper
import androidx.test.core.app.ApplicationProvider
import com.headquarters.garth.car.panels.Box
import com.headquarters.garth.car.panels.Op
import com.headquarters.garth.car.panels.PanelDeck
import com.headquarters.garth.car.panels.PanelLayout
import com.headquarters.garth.car.panels.SceneBuilder
import com.headquarters.garth.car.panels.PanelParser
import com.headquarters.garth.car.voice.AnnouncementFrame
import com.headquarters.garth.car.voice.AnnouncementOutcome
import com.headquarters.garth.car.voice.CarLinkApi
import com.headquarters.garth.car.voice.VoiceState
import java.io.ByteArrayOutputStream
import java.io.File
import java.time.Duration
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.GraphicsMode

/**
 * Draws real car-screen frames, with Android's own graphics on the JVM, and saves them to /tmp/car-panels (or
 * $CAR_PANELS_DIR) so they can be looked at. The sizes are the operator's car: an 800 by 405 surface, 778 by 383 visible
 * full screen, 465 wide in the dashboard card.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class PanelPicturesTest {
    private val out = File(System.getenv("CAR_PANELS_DIR") ?: "/tmp/car-panels").apply { mkdirs() }
    private val full = Rect(22, 22, 800, 405)
    private val card = Rect(0, 22, 465, 405)

    /** A picture to stand in for an attachment: a dusk sky over a road. */
    private val photo: ByteArray = run {
        val b = Bitmap.createBitmap(1200, 800, Bitmap.Config.ARGB_8888)
        val c = Canvas(b)
        c.drawRect(0f, 0f, 1200f, 800f, Paint().apply { shader = LinearGradient(0f, 0f, 0f, 800f, Color.rgb(20, 40, 90), Color.rgb(250, 150, 80), Shader.TileMode.CLAMP) })
        c.drawCircle(860f, 520f, 90f, Paint(Paint.ANTI_ALIAS_FLAG).apply { color = Color.rgb(255, 220, 150) })
        c.drawRect(0f, 600f, 1200f, 800f, Paint().apply { color = Color.rgb(30, 30, 36) })
        c.drawRect(560f, 680f, 640f, 700f, Paint().apply { color = Color.rgb(240, 220, 120) })
        ByteArrayOutputStream().also { b.compress(Bitmap.CompressFormat.PNG, 100, it) }.toByteArray()
    }

    private val api = object : CarLinkApi {
        override fun image(ref: String) = if (ref.contains("broken")) ByteArray(8) else photo
        override fun announcements(since: Long, onEvent: (AnnouncementFrame?) -> Boolean) = Unit
        override fun acknowledge(id: Long, outcome: AnnouncementOutcome) = Unit
        override fun alive() = Unit
        override fun presence(inCar: Boolean) = Unit
        override fun speech(text: String) = ByteArray(0)
        override fun abort() = Unit
    }

    private fun frame(name: String, panelsJson: String, visible: Rect, state: VoiceState = VoiceState.IDLE) {
        val canvas = GarthCanvas(ApplicationProvider.getApplicationContext<Context>(), onTap = {}, api = { api })
        canvas.panelsNow(PanelParser.parseSet(panelsJson)!!, state)
        val bitmap = Bitmap.createBitmap(800, 405, Bitmap.Config.ARGB_8888)
        // the first frame asks for pictures and html; they arrive on other threads, then the frame is drawn again
        repeat(4) {
            canvas.paint(Canvas(bitmap), 800, 405, visible)
            Thread.sleep(300)
            shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(7))
            shadowOf(canvas.canvasLooper).idle()
        }
        canvas.paint(Canvas(bitmap), 800, 405, visible)
        // nothing to scroll: the panel fits its viewport, buttons and all
        canvas.frameNow?.let { f ->
            assertTrue("$name fits", f.laid.height <= f.viewport.height + 0.5f)
            for (hit in f.laid.hits) assertTrue("$name: a button off screen", hit.box.t >= 0f && hit.box.b <= f.viewport.height + 0.5f)
        }
        File(out, "$name.png").outputStream().use { bitmap.compress(Bitmap.CompressFormat.PNG, 100, it) }
        // and a copy beside the build, which is easier to reach from the repo
        File("build/car-panels").apply { mkdirs() }.let { dir -> File(dir, "$name.png").outputStream().use { bitmap.compress(Bitmap.CompressFormat.PNG, 100, it) } }
        canvas.close()
        assertTrue(File(out, "$name.png").length() > 1000)
    }

    @Test
    fun `a draft message, full screen`() = frame(
        "1-draft-message",
        """{"panels":[{"id":"ui_msg_d1","title":"Draft Signal message","createdAt":1,"updatedAt":1,"blocks":[
          {"type":"message","direction":"draft","who":"Ava Stub","via":"Signal","text":"Running about ten minutes late, sorry!\nSave me a seat near the front.\n\n  — sent from the car"}]}]}""",
        full,
        VoiceState.SPEAKING,
    )

    @Test
    fun `an incoming message in the dashboard card`() = frame(
        "2-incoming-message-card",
        """{"panels":[{"id":"ui_car_signal","title":"Signal: Ava Stub","createdAt":1,"updatedAt":1,"blocks":[
          {"type":"message","direction":"incoming","who":"Ava Stub","via":"Signal","at":"Nov 5, 3:04 PM","text":"Are you still coming tonight?? **Mum** says dinner's at 7 :)\nhttps://example.com/a-very-long-link-that-has-to-break-somewhere-in-the-middle"},
          {"type":"message","direction":"sent","who":"Ava Stub","via":"Signal","at":"Nov 5, 2:50 PM","text":"On my way"}]}]}""",
        card,
    )

    @Test
    fun `an image`() = frame(
        "3-image",
        """{"panels":[{"id":"ui_img","title":"The view from the gate","createdAt":1,"updatedAt":1,"blocks":[
          {"type":"image","source":"00000000-0000-0000-0000-000000000000-dusk.png","alt":"Dusk over the road, from the attachment you sent"}]}]}""",
        full,
    )

    private val products = """{"panels":[{"id":"ui_prod","title":"Power banks","createdAt":1,"updatedAt":1,"blocks":[
          {"type":"product","source":"00000000-0000-0000-0000-000000000000-dusk.png","title":"Anker 737 Power Bank (PowerCore 24K) with a very long name","subtitle":"24,000 mAh · 140 W","price":"$89.99","details":[{"key":"Rating","value":"4.7 of 5, 12,408 reviews"},{"key":"Ships","value":"Tomorrow, free with Prime"},{"key":"Weight","value":"630 g"}],"note":"Lowest price in 30 days"},
          {"type":"product","source":"00000000-0000-0000-0000-000000000001-broken.png","title":"A product whose picture failed","price":"$12"}]}]}"""

    @Test
    fun `product cards, full screen`() = frame("9-products", products, full)

    @Test
    fun `product cards in the dashboard card`() = frame("10-products-card", products, card)

    @Test
    fun `a product whose picture failed`() = frame(
        "11-product-failed",
        """{"panels":[{"id":"ui_prod","title":"Power banks","createdAt":1,"updatedAt":1,"blocks":[
          {"type":"product","source":"00000000-0000-0000-0000-000000000001-broken.png","title":"A product whose picture failed","price":"$12"}]}]}""",
        full,
    )

    /** The panel from release 0.1.13 whose Buy now button was cut off while driving. */
    private val buy = """{"panels":[{"id":"ui_buy","title":"Anker 737 Power Bank","createdAt":1,"updatedAt":1,"blocks":[
          {"type":"product","source":"00000000-0000-0000-0000-000000000000-dusk.png","title":"Anker 737 Power Bank (PowerCore 24K) with a very long name","subtitle":"24,000 mAh · 140 W","price":"$89.99","details":[{"key":"Rating","value":"4.7 of 5, 12,408 reviews"},{"key":"Ships","value":"Tomorrow, free with Prime"},{"key":"Weight","value":"630 g"},{"key":"Ports","value":"2 USB-C, 1 USB-A"},{"key":"Colour","value":"Black"}],"note":"Lowest price in 30 days"},
          {"type":"actions","items":[{"label":"Buy now","say":"buy it"}]}]}]}"""

    @Test
    fun `html is never drawn with its text below the readable floor`() {
        // fits as it is: full size
        assertEquals(1f, PanelPainter.htmlScale(400f, 300f, 400, 200), 0.001f)
        // a little too tall: shrunk to fit
        assertEquals(0.9f, PanelPainter.htmlScale(400f, 180f, 400, 200), 0.001f)
        // far too tall: held at the floor, and the painter crops it to the box
        assertEquals(PanelLayout.MIN_TEXT_SCALE, PanelPainter.htmlScale(400f, 100f, 400, 3000), 0.001f)
        // rendered at twice the box's width: the floor is against the box's width
        assertEquals(PanelLayout.MIN_TEXT_SCALE / 2, PanelPainter.htmlScale(400f, 100f, 800, 6000), 0.001f)
    }

    @Test
    fun `every outline, its stroke included, stays inside the viewport, buttons flush with its edges too`() {
        // the stroke is drawn inside its box: all of it, half its width either side of the path, within the box
        val box = Box(0f, 0f, 100f, 56f)
        val inner = PanelPainter.strokeBounds(box, 3f)
        assertEquals(Box(1.5f, 1.5f, 98.5f, 54.5f), inner)
        val fonts = PanelFonts(1f)
        val deck = PanelDeck()
        deck.update(PanelParser.parseSet(buy)!!)
        for (visible in listOf(full, card)) {
            val f = SceneBuilder(fonts, fonts.unit).build(800, 405, Box(visible.left.toFloat(), visible.top.toFloat(), visible.right.toFloat(), visible.bottom.toFloat()), deck).frame!!
            val stroked = f.laid.ops.filterIsInstance<Op.Rect>().filter { it.stroke != null }
            assertTrue(stroked.isNotEmpty())
            for (op in stroked) {
                val w = op.strokeWidth * fonts.unit
                val outer = PanelPainter.strokeBounds(op.box, w).inset(-w / 2)
                assertTrue("$outer outside ${f.viewport.width}x${f.viewport.height}", outer.l >= -0.01f && outer.t >= -0.01f && outer.r <= f.viewport.width + 0.01f && outer.b <= f.viewport.height + 0.01f)
            }
            // the button is flush with the viewport's left, right and bottom: its outline would be cut if centred on its box
            val button = f.laid.hits.single().box
            assertTrue("flush: $button", button.l <= 0.01f && button.r >= f.viewport.width - 0.01f && button.b >= f.viewport.height - 0.01f)
        }
    }

    @Test
    fun `a product with a Buy now button, full screen`() = frame("12-product-buy", buy, full)

    @Test
    fun `a product with a Buy now button in the dashboard card`() = frame("13-product-buy-card", buy, card)

    @Test
    fun `a long list, cut with a line saying there's more`() = frame(
        "14-long-list-card",
        """{"panels":[{"id":"ui_list","title":"Stations on the way","createdAt":1,"updatedAt":1,"blocks":[
          {"type":"list","ordered":true,"items":[${(1..25).joinToString(",") { "\"Station $it, about $it miles on, past the long bridge on the left\"" }}]},
          {"type":"actions","items":[{"label":"Go to the first","say":"go to the first"},{"label":"Cancel","say":"cancel"}]}]}]}""",
        card,
    )

    @Test
    fun `a table and a chart, the newest of three`() = frame(
        "4-table-and-chart",
        """{"panels":[
          {"id":"ui_a","title":"Fuel this week","createdAt":3,"updatedAt":3,"blocks":[
            {"type":"chart","kind":"bar","title":"Litres a day","labels":["Mon","Tue","Wed","Thu","Fri","Sat","Sun"],"series":[{"name":"This week","values":[12,8,15,null,9,22,4]},{"name":"Last week","values":[10,11,9,14,8,18,6]}],"unit":"L"},
            {"type":"table","columns":["Station","Price","Open","Distance"],"rows":[["Shell, Main St",1.89,true,"0.4 mi"],["BP Riverside",1.84,false,"1.2 mi"],["Costco",1.72,true,"3.8 mi, past the long bridge on the left"]]}]},
          {"id":"ui_b","title":"Older","createdAt":2,"updatedAt":2,"blocks":[{"type":"text","text":"b"}]},
          {"id":"ui_c","title":"Oldest","createdAt":1,"updatedAt":1,"blocks":[{"type":"text","text":"c"}]}]}""",
        full,
    )

    @Test
    fun `a draft with actions`() = frame(
        "5-actions",
        """{"panels":[{"id":"ui_x","title":"Send it?","createdAt":1,"updatedAt":1,"blocks":[
          {"type":"message","direction":"draft","who":"Mum","via":"SMS","text":"Home by 7."},
          {"type":"actions","items":[{"label":"Send it","say":"yes, send it"},{"label":"Read it again","say":"read it again"},{"label":"Cancel","say":"no, don't send it"}]}]}]}""",
        full,
        VoiceState.LISTENING,
    )

    @Test
    fun `stats, a live task and steps`() = frame(
        "7-stats-task-steps",
        """{"panels":[{"id":"ui_y","title":"Trip","createdAt":1,"updatedAt":1,"blocks":[
          {"type":"stats","items":[{"label":"ETA","value":"12 min","tone":"good"},{"label":"Traffic","value":"Heavy","tone":"warn"},{"label":"Fuel","value":"41%"}]},
          {"type":"task","taskId":"t1","title":"Build the car APK","status":"running","outpost":"PC"},
          {"type":"steps","items":[{"title":"Draft the reply","status":"done"},{"title":"Read it back","status":"active","detail":"waiting for your yes"},{"title":"Send","status":"pending"}]}]}]}""",
        full,
    )

    @Test
    fun `html, which this JVM can't render, as its first lines`() = frame(
        "8-html-as-text",
        """{"panels":[{"id":"ui_h","title":"A diagram","createdAt":1,"updatedAt":1,"blocks":[
          {"type":"html","html":"<h3>Route options</h3><ul><li>Motorway: 34 min</li><li>Back roads: 41 min</li></ul><script>document.body.style.color='red'</script>"}]}]}""",
        full,
    )

    @Test
    fun `every other block, fitted, with html shown as text`() = frame(
        "6-everything-fitted",
        """{"panels":[{"id":"ui_all","title":"Everything else","createdAt":1,"updatedAt":1,"blocks":[
          {"type":"heading","text":"Trip summary"},
          {"type":"text","text":"Text with **bold** and `code`, wrapped across lines as needed."},
          {"type":"callout","tone":"warn","title":"Roadworks","text":"The M4 is down to one lane at junction 12."},
          {"type":"kv","items":[{"key":"From","value":"Home"},{"key":"To","value":"The office, 3rd floor"}]},
          {"type":"list","items":["Pick up the parcel","Fill up"],"ordered":true},
          {"type":"progress","label":"Download","value":64},
          {"type":"chart","kind":"line","labels":["6","7","8","9","10"],"series":[{"name":"Speed","values":[30,45,62,58,70]}],"unit":""},
          {"type":"code","code":"fun main() {\n    println(\"hi\")\n}","language":"kotlin"},
          {"type":"html","html":"<h3>A diagram</h3><p>Drawn as <b>HTML</b>.</p><svg width='100' height='40'><rect width='100' height='40'/></svg>"}]}]}""",
        full,
    )
}
