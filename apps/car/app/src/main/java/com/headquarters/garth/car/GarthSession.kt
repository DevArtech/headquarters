package com.headquarters.garth.car

import android.content.Intent
import androidx.car.app.Screen
import androidx.car.app.Session
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import com.headquarters.garth.car.audio.AndroidAudioFocus
import com.headquarters.garth.car.audio.MainThreadScheduler
import com.headquarters.garth.car.audio.ToneGeneratorCues
import com.headquarters.garth.car.voice.FakeReplyPlayer
import com.headquarters.garth.car.voice.FakeTurnBackend
import com.headquarters.garth.car.voice.FakeVoiceCapture
import com.headquarters.garth.car.voice.VoiceController

class GarthSession : Session() {
    override fun onCreateScreen(intent: Intent): Screen {
        val scheduler = MainThreadScheduler()
        val cues = ToneGeneratorCues()

        // Phase 1: everything but focus and tones is fake. Real audio replaces these three,
        // using CarMicVoiceCapture for FakeVoiceCapture.
        val controller = VoiceController(
            capture = FakeVoiceCapture(scheduler),
            backend = FakeTurnBackend(scheduler),
            player = FakeReplyPlayer(scheduler),
            cues = cues,
            focus = AndroidAudioFocus(carContext),
            scheduler = scheduler,
        )

        lifecycle.addObserver(object : DefaultLifecycleObserver {
            // Off the car screen, the panel must not keep listening or hold the operator's music paused.
            override fun onStop(owner: LifecycleOwner) = controller.reset()

            override fun onDestroy(owner: LifecycleOwner) = cues.close()
        })

        return TalkScreen(carContext, controller)
    }
}
