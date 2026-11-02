package com.headquarters.garth.car

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Handler
import android.os.Looper
import androidx.car.app.Screen
import androidx.car.app.Session
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import com.headquarters.garth.car.audio.AndroidAudioFocus
import com.headquarters.garth.car.audio.AudioTrackCues
import com.headquarters.garth.car.audio.AudioTrackReplyPlayer
import com.headquarters.garth.car.audio.CarMicVoiceCapture
import com.headquarters.garth.car.audio.DeviceVoice
import com.headquarters.garth.car.audio.MainThreadScheduler
import com.headquarters.garth.car.hq.HttpHqApi
import com.headquarters.garth.car.hq.PairingStore
import com.headquarters.garth.car.voice.HqTurnBackend
import com.headquarters.garth.car.voice.TurnError
import com.headquarters.garth.car.voice.VoiceController

class GarthSession : Session() {
    override fun onCreateScreen(intent: Intent): Screen {
        val scheduler = MainThreadScheduler()
        val cues = AudioTrackCues(carContext)
        val voice = DeviceVoice(carContext)
        val pairing = PairingStore(carContext)
        val main = Handler(Looper.getMainLooper())

        val controller = VoiceController(
            capture = CarMicVoiceCapture(carContext),
            backend = HqTurnBackend(
                api = { pairing.load()?.let { HttpHqApi(it.url, it.credential) } },
                post = { task -> main.post { task() } },
            ),
            player = AudioTrackReplyPlayer(voice),
            cues = cues,
            focus = AndroidAudioFocus(carContext),
            scheduler = scheduler,
            errorVoice = voice,
            preflight = {
                when {
                    pairing.load() == null -> TurnError.NOT_PAIRED
                    carContext.checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED -> TurnError.NO_MIC_PERMISSION
                    else -> null
                }
            },
        )

        lifecycle.addObserver(object : DefaultLifecycleObserver {
            // Off the car screen, the panel must not keep listening or hold the operator's music paused.
            override fun onStop(owner: LifecycleOwner) = controller.reset()

            override fun onDestroy(owner: LifecycleOwner) {
                cues.close()
                voice.close()
            }
        })

        return TalkScreen(carContext, controller)
    }
}
