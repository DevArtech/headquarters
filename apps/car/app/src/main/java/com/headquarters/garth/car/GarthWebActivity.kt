package com.headquarters.garth.car

import android.Manifest
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import androidx.browser.customtabs.CustomTabsCallback
import com.google.androidbrowserhelper.trusted.LauncherActivity
import com.google.androidbrowserhelper.trusted.SessionStore
import com.google.androidbrowserhelper.trusted.SharedPreferencesTokenStore
import com.google.androidbrowserhelper.trusted.TwaLauncher

/**
 * The launcher icon: Headquarters' web app in a Trusted Web Activity, configured in the manifest. Pairing stays on
 * PairActivity, reached by a long press on the icon or a garth-car:// link.
 *
 * It's also what starts the car link now that this is the first screen people open, and it asks for notifications first
 * rather than over the page. A verified TWA's web push depends on the same permission (DelegationService).
 */
class GarthWebActivity : LauncherActivity() {
    private var askingForNotifications = false

    override fun onCreate(savedInstanceState: Bundle?) {
        // A shared link or text (YouTube, a browser...) opens Headquarters at /?shared=..., which fills the message box.
        // Chrome's own POST share was dropped for text shares on the operator's phone, so text no longer depends on it.
        // Shared files still go the share-target way.
        defaultUrl()?.let { base ->
            sharedTextUrl(base, intent.action, intent.getStringExtra(Intent.EXTRA_TEXT), intent.getStringExtra(Intent.EXTRA_SUBJECT),
                intent.hasExtra(Intent.EXTRA_STREAM))?.let { url ->
                intent = Intent(Intent.ACTION_VIEW, Uri.parse(url)).setComponent(componentName).addFlags(intent.flags)
            }
        }
        CarLinkService.start(this) // opening this once is also what lets it start at boot from then on
        super.onCreate(savedInstanceState) // calls shouldLaunchImmediately, unless this is only a trampoline back to the page
        if (askingForNotifications && !isFinishing) {
            getSharedPreferences(PREFERENCES, MODE_PRIVATE).edit().putBoolean(ASKED, true).apply()
            requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), REQUEST_NOTIFICATIONS)
        }
    }

    override fun shouldLaunchImmediately(): Boolean {
        askingForNotifications = shouldAskForNotifications(
            Build.VERSION.SDK_INT,
            checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED,
            getSharedPreferences(PREFERENCES, MODE_PRIVATE).getBoolean(ASKED, false),
        )
        return !askingForNotifications
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode == REQUEST_NOTIFICATIONS && askingForNotifications) {
            askingForNotifications = false
            launchTwa() // whatever the answer: everything but notifications works without it
        }
    }

    /**
     * Chrome, which holds the login cookie and the web push subscription, even if another browser is the default. Without
     * it, the library's own choice and fallback, and the library's fallback too if Chrome turns out not to bind.
     */
    override fun createTwaLauncher(): TwaLauncher {
        if (!chromeUsable()) return super.createTwaLauncher()
        return TwaLauncher(this, CHROME, SessionStore.makeSessionId(taskId), SharedPreferencesTokenStore(this)) // as the library's own
    }

    private fun defaultUrl(): String? = try {
        packageManager.getActivityInfo(componentName, PackageManager.GET_META_DATA).metaData
            ?.getString("android.support.customtabs.trusted.DEFAULT_URL")
    } catch (e: PackageManager.NameNotFoundException) {
        null
    }

    private fun chromeUsable() = try {
        val info: ApplicationInfo = packageManager.getApplicationInfo(CHROME, 0)
        info.enabled
    } catch (e: PackageManager.NameNotFoundException) {
        false
    }

    /**
     * The library's default callback (QualityEnforcer) throws in this app if the browser reports a quality failure. A page
     * that can't load is ordinary here, with Tailscale off, and must never take the car link's process down with it.
     */
    override fun getCustomTabsCallback() = CustomTabsCallback()

    internal companion object {
        private const val CHROME = "com.android.chrome"
        private const val PREFERENCES = "garth_web"
        private const val ASKED = "asked_for_notifications"
        private const val REQUEST_NOTIFICATIONS = 3

        /**
         * The page to open for a share of text alone (a link, usually): Headquarters with the text in ?shared=. Null for anything
         * else, files included, which keep the share-target route.
         */
        fun sharedTextUrl(base: String, action: String?, text: String?, subject: String?, hasStream: Boolean): String? {
            if (action != Intent.ACTION_SEND || hasStream) return null
            val shared = listOfNotNull(subject?.trim(), text?.trim()).filter { it.isNotEmpty() }.distinct().joinToString("\n")
            if (shared.isEmpty()) return null
            return Uri.parse(base).buildUpon().path("/").clearQuery().appendQueryParameter("shared", shared.take(4000)).build().toString()
        }

        /** Once only, and only where Android has the permission. A no is respected; Android settings can change it. */
        fun shouldAskForNotifications(sdk: Int, granted: Boolean, askedBefore: Boolean) = sdk >= 33 && !granted && !askedBefore
    }
}
