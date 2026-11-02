package com.headquarters.garth.car

import androidx.annotation.DrawableRes
import androidx.car.app.CarContext
import androidx.car.app.Screen
import androidx.car.app.model.Action
import androidx.car.app.model.CarIcon
import androidx.car.app.model.Pane
import androidx.car.app.model.PaneTemplate
import androidx.car.app.model.Row
import androidx.car.app.model.Template
import androidx.core.graphics.drawable.IconCompat
import com.headquarters.garth.car.voice.VoiceController
import com.headquarters.garth.car.voice.VoiceState

/**
 * One PaneTemplate: the orb, and the Talk action.
 *
 * Refresh rule, from PaneTemplate's docs: a new template doesn't count against the host's limit of
 * five if "the template title has not changed, and the number of rows and the title (not counting
 * spans) of each row ... have not changed". The image isn't part of that. So only the image may
 * change between states: there's no template title, and the one row (the library won't build a
 * pane without one) keeps a fixed title. TalkScreenTest guards this.
 */
class TalkScreen(carContext: CarContext, private val controller: VoiceController) : Screen(carContext) {
    init {
        controller.onStateChanged = { invalidate() }
    }

    override fun onGetTemplate(): Template {
        val talk = Action.Builder()
            .setTitle(carContext.getString(R.string.talk))
            .setIcon(CarIcon.Builder(IconCompat.createWithResource(carContext, R.drawable.ic_mic)).build())
            .setFlags(Action.FLAG_PRIMARY)
            .setOnClickListener { controller.talk() }
            .build()

        val pane = Pane.Builder()
            .addRow(Row.Builder().setTitle(carContext.getString(R.string.row_title)).build())
            .setImage(CarIcon.Builder(IconCompat.createWithResource(carContext, orbFor(controller.state))).build())
            .addAction(talk)
            .build()

        return PaneTemplate.Builder(pane).build()
    }
}

@DrawableRes
fun orbFor(state: VoiceState): Int = when (state) {
    VoiceState.IDLE -> R.drawable.orb_idle
    VoiceState.LISTENING -> R.drawable.orb_listening
    VoiceState.TRANSCRIBING -> R.drawable.orb_transcribing
    VoiceState.THINKING -> R.drawable.orb_thinking
    VoiceState.SPEAKING -> R.drawable.orb_speaking
    VoiceState.ERROR -> R.drawable.orb_error
}
