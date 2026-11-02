package com.headquarters.garth.car

import android.util.Log
import androidx.annotation.ColorInt
import androidx.annotation.StringRes
import androidx.car.app.AppManager
import androidx.car.app.CarContext
import androidx.car.app.Screen
import androidx.car.app.model.Action
import androidx.car.app.model.ActionStrip
import androidx.car.app.model.CarIcon
import androidx.car.app.model.Template
import androidx.car.app.navigation.model.NavigationTemplate
import androidx.core.graphics.drawable.IconCompat
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import com.headquarters.garth.car.voice.VoiceController
import com.headquarters.garth.car.voice.VoiceState

/**
 * The whole screen is GarthCanvas, on the surface a NavigationTemplate gives. The template itself holds only the Talk
 * action. This never starts navigation, so it shouldn't take over from Google Maps' directions.
 */
class TalkScreen(carContext: CarContext, private val controller: VoiceController) : Screen(carContext) {
    private val canvas = GarthCanvas(carContext) { controller.talk() }

    init {
        // again each time the screen starts: the host doesn't always offer its surface after the first call
        lifecycle.addObserver(object : DefaultLifecycleObserver {
            override fun onStart(owner: LifecycleOwner) {
                Log.i("GarthCar", "screen started; asking for the surface")
                carContext.getCarService(AppManager::class.java).setSurfaceCallback(canvas)
                invalidate()
            }

            override fun onDestroy(owner: LifecycleOwner) = canvas.close()
        })
        canvas.show(controller.state)
        controller.onStateChanged = {
            canvas.show(controller.state)
            invalidate()
        }
    }

    override fun onGetTemplate(): Template {
        val state = controller.state
        val talk = Action.Builder()
            .setTitle(carContext.getString(if (state == VoiceState.LISTENING) R.string.talk_done else R.string.talk))
            .setIcon(CarIcon.Builder(IconCompat.createWithResource(carContext, R.drawable.ic_mic)).build())
            .setOnClickListener { controller.talk() }
            .build()
        return NavigationTemplate.Builder()
            .setActionStrip(ActionStrip.Builder().addAction(talk).build())
            .build()
    }
}

/** The orb's colour, as G.A.R.T.H.'s name has on the web. */
@ColorInt
fun toneOf(state: VoiceState): Int = when (state) {
    VoiceState.IDLE -> 0xFF4FD1FF.toInt()
    VoiceState.LISTENING -> 0xFF7FE0FF.toInt()
    VoiceState.TRANSCRIBING -> 0xFF7C8CFF.toInt()
    VoiceState.THINKING -> 0xFF9B7BFF.toInt()
    VoiceState.SPEAKING -> 0xFF2EE6C5.toInt()
    VoiceState.ERROR -> 0xFFFFB547.toInt()
}

@StringRes
fun wordFor(state: VoiceState): Int = when (state) {
    VoiceState.IDLE -> R.string.state_idle
    VoiceState.LISTENING -> R.string.state_listening
    VoiceState.TRANSCRIBING -> R.string.state_transcribing
    VoiceState.THINKING -> R.string.state_thinking
    VoiceState.SPEAKING -> R.string.state_speaking
    VoiceState.ERROR -> R.string.state_error
}

/** The recorded loop for a state: the web orb has four moods, and the word and colour tell the rest apart. */
fun loopFor(state: VoiceState): String = when (state) {
    VoiceState.IDLE, VoiceState.LISTENING -> "idle"
    VoiceState.TRANSCRIBING, VoiceState.THINKING -> "thinking"
    VoiceState.SPEAKING -> "speaking"
    VoiceState.ERROR -> "alert"
}
