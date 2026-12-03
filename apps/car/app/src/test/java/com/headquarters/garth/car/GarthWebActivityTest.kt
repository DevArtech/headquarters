package com.headquarters.garth.car

import android.Manifest
import android.app.Application
import android.content.ComponentName
import android.content.Intent
import android.content.res.XmlResourceParser
import android.net.Uri
import androidx.test.core.app.ApplicationProvider
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf

/** What the launcher now opens, against the merged manifest, and that the car's side of the app still hangs off it. */
@RunWith(RobolectricTestRunner::class)
class GarthWebActivityTest {
    private val app = ApplicationProvider.getApplicationContext<Application>()
    private val pkg = app.packageName

    private fun activityFor(intent: Intent) =
        app.packageManager.queryIntentActivities(intent.setPackage(pkg), 0).map { it.activityInfo.name }

    @Test
    fun `the launcher icon opens the web app and nothing else`() {
        val launcher = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
        assertEquals(listOf(GarthWebActivity::class.java.name), activityFor(launcher))
    }

    @Test
    fun `a pairing link still goes to the pairing screen`() {
        val link = Intent(Intent.ACTION_VIEW, Uri.parse("garth-car://pair?url=x")).addCategory(Intent.CATEGORY_BROWSABLE)
        assertEquals(listOf(PairActivity::class.java.name), activityFor(link))
    }

    @Test
    fun `shares from other apps reach the web app`() {
        for (action in listOf(Intent.ACTION_SEND, Intent.ACTION_SEND_MULTIPLE)) {
            assertEquals(listOf(GarthWebActivity::class.java.name), activityFor(Intent(action).setType("image/png")))
        }
    }

    @Test
    fun `the share target matches the web manifest's receiver`() {
        val target = JSONObject(app.getString(R.string.share_target))
        assertEquals("/share-target", target.getString("action"))
        assertEquals("POST", target.getString("method"))
        assertEquals("multipart/form-data", target.getString("enctype"))
        val params = target.getJSONObject("params")
        assertEquals("title", params.getString("title"))
        assertEquals("text", params.getString("text"))
        assertEquals("files", params.getJSONArray("files").getJSONObject(0).getString("name"))
    }

    @Test
    fun `the long press shortcut opens the pairing screen`() {
        val parser: XmlResourceParser = app.resources.getXml(R.xml.shortcuts)
        var targetClass: String? = null
        while (parser.eventType != XmlResourceParser.END_DOCUMENT) {
            if (parser.eventType == XmlResourceParser.START_TAG && parser.name == "intent") {
                targetClass = parser.getAttributeValue(ANDROID, "targetClass")
                assertEquals(pkg, parser.getAttributeValue(ANDROID, "targetPackage"))
            }
            parser.next()
        }
        assertEquals(PairActivity::class.java.name, targetClass)
        assertNotNull(app.packageManager.getActivityInfo(ComponentName(pkg, targetClass!!), 0))
    }

    @Test
    fun `the first open starts the car link and asks before opening the page`() {
        shadowOf(app).denyPermissions(Manifest.permission.POST_NOTIFICATIONS) // Robolectric otherwise grants what the manifest declares
        // as a launcher opens it: without this flag the library restarts the activity in a new task and finishes this one
        val launch = Intent(app, GarthWebActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        val controller = Robolectric.buildActivity(GarthWebActivity::class.java, launch).create()
        val activity = controller.get()

        assertEquals(CarLinkService::class.java.name, shadowOf(app).nextStartedService.component?.className)
        val asked = shadowOf(activity).lastRequestedPermission
        assertNotNull(asked)
        assertEquals(listOf(Manifest.permission.POST_NOTIFICATIONS), asked.requestedPermissions.toList())
        assertFalse(activity.isFinishing) // still here, waiting for the answer
        controller.destroy() // the library counts live instances in a static
    }

    @Test
    fun `with notifications already allowed, it opens the page without crashing`() {
        // the path every launch after the first takes. It once crashed here: the library's site settings activity wasn't declared
        val launch = Intent(app, GarthWebActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        shadowOf(app).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)
        val controller = Robolectric.buildActivity(GarthWebActivity::class.java, launch).create()
        assertEquals(null, shadowOf(controller.get()).lastRequestedPermission)
        controller.destroy()
    }

    @Test
    fun `the library's site settings activity is declared`() {
        val name = "com.google.androidbrowserhelper.trusted.ManageDataLauncherActivity"
        val info = app.packageManager.getActivityInfo(ComponentName(pkg, name), android.content.pm.PackageManager.MATCH_DISABLED_COMPONENTS)
        assertEquals(name, info.name)
    }

    @Test
    fun `it asks once, and only where Android has the permission`() {
        assertTrue(GarthWebActivity.shouldAskForNotifications(sdk = 33, granted = false, askedBefore = false))
        assertFalse(GarthWebActivity.shouldAskForNotifications(sdk = 33, granted = false, askedBefore = true))
        assertFalse(GarthWebActivity.shouldAskForNotifications(sdk = 33, granted = true, askedBefore = false))
        assertFalse(GarthWebActivity.shouldAskForNotifications(sdk = 32, granted = false, askedBefore = false))
    }

    private companion object {
        const val ANDROID = "http://schemas.android.com/apk/res/android"
    }

    @Test
    fun `a shared link opens Headquarters with the link in shared`() {
        val url = GarthWebActivity.sharedTextUrl("https://hq.example/", Intent.ACTION_SEND, "https://youtu.be/abc?si=1", null, false)
        assertEquals("https://hq.example/?shared=https%3A%2F%2Fyoutu.be%2Fabc%3Fsi%3D1", url)
        assertEquals("https://youtu.be/abc?si=1", Uri.parse(url).getQueryParameter("shared"))
    }

    @Test
    fun `a subject and text share both, and files or other actions keep the old route`() {
        val url = GarthWebActivity.sharedTextUrl("https://hq.example/", Intent.ACTION_SEND, "https://x.test/v", "A title", false)
        assertEquals("A title\nhttps://x.test/v", Uri.parse(url).getQueryParameter("shared"))
        assertEquals(null, GarthWebActivity.sharedTextUrl("https://hq.example/", Intent.ACTION_SEND, "t", null, true))
        assertEquals(null, GarthWebActivity.sharedTextUrl("https://hq.example/", Intent.ACTION_SEND_MULTIPLE, "t", null, false))
        assertEquals(null, GarthWebActivity.sharedTextUrl("https://hq.example/", Intent.ACTION_SEND, "  ", null, false))
    }
}
