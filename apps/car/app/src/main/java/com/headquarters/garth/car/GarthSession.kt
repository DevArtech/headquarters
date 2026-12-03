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
import com.headquarters.garth.car.audio.AudioTrackReplyPlayer
import com.headquarters.garth.car.audio.CarMicVoiceCapture
import com.headquarters.garth.car.audio.DeviceVoice
import com.headquarters.garth.car.audio.MainThreadScheduler
import com.headquarters.garth.car.hq.HttpHqApi
import com.headquarters.garth.car.hq.PairingStore
import com.headquarters.garth.car.panels.PanelStream
import com.headquarters.garth.car.voice.AnnouncementStream
import com.headquarters.garth.car.voice.HqTurnBackend
import com.headquarters.garth.car.voice.SilentToneCues
import com.headquarters.garth.car.voice.TurnError
import com.headquarters.garth.car.voice.VoiceController

class GarthSession : Session() {
    /** Only logged: Google's docs don't say what the launcher sends, or whether tapping an icon while the app is in the card sends this. */
    override fun onNewIntent(intent: Intent) = CarTrace.line("new intent: ${describe(intent)}")

    /** What the intent looks like, not what's in it. Short, since Headquarters refuses a whole batch over one long line. */
    private fun describe(intent: Intent): String {
        val extras = runCatching { intent.extras?.keySet() }.getOrNull()
        return "action ${intent.action}, categories ${intent.categories}, data ${intent.data != null}, extras $extras".take(170)
    }

    override fun onCreateScreen(intent: Intent): Screen {
        val scheduler = MainThreadScheduler()
        val voice = DeviceVoice(carContext)
        val pairing = PairingStore(carContext)
        val main = Handler(Looper.getMainLooper())
        val linkApi = { pairing.load()?.let { HttpHqApi(it.url, it.credential) } }
        CarTrace.sendWith(linkApi)
        CarTrace.line("session created at car API ${carContext.carAppApiLevel}: ${describe(intent)}")

        // held for the whole session, not just while the panel is on screen, so G.A.R.T.H. can speak from behind Maps
        lateinit var controller: VoiceController
        val announcements = AnnouncementStream(
            api = linkApi,
            deliver = { announcement -> main.post { controller.announce(announcement) } },
        )

        controller = VoiceController(
            capture = CarMicVoiceCapture(carContext),
            backend = HqTurnBackend(
                api = { pairing.load()?.let { HttpHqApi(it.url, it.credential) } },
                post = { task -> main.post { task() } },
            ),
            player = AudioTrackReplyPlayer(voice),
            cues = SilentToneCues,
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
            announcements = CarAnnouncer(carContext, linkApi, announcements),
            trace = CarTrace::line,
        )
        announcements.start()

        // the Car channel's panels, held open for the session like the announcements, so they're current when the panel shows
        lateinit var screen: TalkScreen
        val panels = PanelStream(api = linkApi, deliver = { set -> main.post { screen.showPanels(set) } })
        screen = TalkScreen(carContext, controller, linkApi)
        panels.start()

        lifecycle.addObserver(object : DefaultLifecycleObserver {
            // While the panel is on screen is when Android is likeliest to allow it; it also starts at boot and from the phone's screen.
            override fun onStart(owner: LifecycleOwner) {
                CarTrace.line("session started in ${controller.state}")
                controller.panelShown()
                CarLinkService.start(carContext)
            }

            // The backup camera looks like this too, so a turn already under way has to survive it, even mid-sentence. Its reply is still said.
            override fun onStop(owner: LifecycleOwner) {
                CarTrace.line("session stopped in ${controller.state}")
                controller.panelHidden()
            }

            // The car's gone, or the host ended the session. A reply kept going from here would come out of the phone.
            override fun onDestroy(owner: LifecycleOwner) {
                CarTrace.line("session destroyed in ${controller.state}")
                announcements.stop()
                panels.stop()
                controller.shutdown()
                voice.close()
            }
        })

        return screen
    }
}
