package com.headquarters.garth.car

import android.Manifest
import android.app.Activity
import android.content.ClipboardManager
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.text.InputType
import android.view.Gravity
import android.view.View
import android.view.WindowManager
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import com.headquarters.garth.car.hq.HttpHqApi
import com.headquarters.garth.car.hq.PairingStore
import com.headquarters.garth.car.voice.PairingLink
import java.io.IOException
import java.net.URI
import java.security.GeneralSecurityException
import kotlin.concurrent.thread

/**
 * The phone's own screen, used parked: pair with Headquarters and allow the microphone. A link from outside only fills the
 * field and says which Headquarters it's for: pairing always takes a tap here, so a link on some web page can't quietly
 * point the app, and the operator's voice, at another server.
 */
class PairActivity : Activity() {
    private lateinit var store: PairingStore
    private lateinit var status: TextView
    private lateinit var field: EditText
    private lateinit var pair: Button
    private lateinit var mic: Button
    private lateinit var forget: Button
    private val main = Handler(Looper.getMainLooper())

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_SECURE) // the code and the screen stay out of screenshots and recents
        store = PairingStore(this)

        val space = (16 * resources.displayMetrics.density).toInt()
        status = TextView(this).apply { textSize = 18f }
        field = EditText(this).apply {
            hint = getString(R.string.pair_hint)
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI or InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
            setSingleLine()
        }
        pair = Button(this).apply {
            text = getString(R.string.pair_action)
            setOnClickListener { attemptPairing() }
        }
        mic = Button(this).apply {
            text = getString(R.string.pair_allow_mic)
            setOnClickListener { askForMic() }
        }
        forget = Button(this).apply {
            text = getString(R.string.pair_forget)
            setOnClickListener {
                store.clear()
                refresh()
            }
        }
        val column = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_HORIZONTAL
            setPadding(space, space, space, space)
            for (view in listOf<View>(status, field, pair, mic, forget)) {
                addView(view, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { topMargin = space })
            }
        }
        val scroll = ScrollView(this).apply {
            addView(column)
            fitsSystemWindows = true // target SDK 36 draws edge to edge
        }
        setContentView(scroll)
        takeLink(intent)
        refresh()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        takeLink(intent)
        refresh()
    }

    override fun onResume() {
        super.onResume()
        refresh()
    }

    private fun takeLink(intent: Intent?) {
        val link = intent?.takeIf { it.action == Intent.ACTION_VIEW }?.dataString ?: return
        if (PairingLink.parse(link) != null) field.setText(link)
    }

    private fun refresh() {
        val paired = store.load()
        val micAllowed = hasMic()
        val typed = PairingLink.parse(field.text.toString())
        status.text = when {
            typed != null -> getString(R.string.pair_confirm, host(typed.url))
            paired == null -> getString(R.string.pair_not_paired)
            !micAllowed -> getString(R.string.pair_needs_mic)
            else -> getString(R.string.pair_ready, host(paired.url))
        }
        mic.visibility = if (micAllowed) View.GONE else View.VISIBLE
        forget.visibility = if (paired != null) View.VISIBLE else View.GONE
    }

    private fun host(url: String) = URI(url).host ?: url

    private fun attemptPairing() {
        val pasted = field.text.toString().ifBlank { clipboardText() }
        val link = PairingLink.parse(pasted)
        if (link == null) {
            status.text = getString(R.string.pair_bad_link)
            return
        }
        field.setText(pasted)
        pair.isEnabled = false
        status.text = getString(R.string.pair_working, host(link.url))
        thread(name = "pair") {
            val outcome: String? = try {
                val paired = HttpHqApi.redeem(link.url, link.code)
                when {
                    paired == null -> getString(R.string.pair_refused)
                    paired.url != link.url -> getString(R.string.pair_refused)
                    else -> {
                        store.save(PairingStore.Pairing(paired.url, paired.credential))
                        null
                    }
                }
            } catch (e: IOException) {
                getString(R.string.pair_unreachable)
            } catch (e: org.json.JSONException) {
                getString(R.string.pair_refused)
            } catch (e: GeneralSecurityException) {
                getString(R.string.pair_not_saved)
            } catch (e: IllegalStateException) {
                getString(R.string.pair_not_saved)
            }
            main.post {
                if (isDestroyed) return@post
                pair.isEnabled = true
                if (outcome != null) {
                    status.text = outcome
                } else {
                    field.setText("")
                    refresh()
                    if (!hasMic()) askForMic()
                }
            }
        }
    }

    private fun clipboardText(): String {
        val clip = getSystemService(ClipboardManager::class.java)?.primaryClip ?: return ""
        return if (clip.itemCount > 0) clip.getItemAt(0).coerceToText(this).toString() else ""
    }

    private fun hasMic() = checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED

    private fun askForMic() = requestPermissions(arrayOf(Manifest.permission.RECORD_AUDIO), REQUEST_MIC)

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        refresh()
    }

    private companion object {
        const val REQUEST_MIC = 1
    }
}
