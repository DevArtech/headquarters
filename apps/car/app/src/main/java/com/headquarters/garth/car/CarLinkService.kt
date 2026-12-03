package com.headquarters.garth.car

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.media.AudioManager
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import androidx.car.app.connection.CarConnection
import androidx.lifecycle.LiveData
import androidx.lifecycle.Observer
import com.headquarters.garth.car.audio.MainThreadScheduler
import com.headquarters.garth.car.hq.HttpHqApi
import com.headquarters.garth.car.hq.PairingStore
import com.headquarters.garth.car.voice.CarConnectGate
import com.headquarters.garth.car.voice.CarConnected
import com.headquarters.garth.car.voice.HqException
import com.headquarters.garth.car.voice.PresenceReporter
import kotlin.concurrent.thread

/**
 * A small foreground service on the phone, with a permanent notification, which the operator accepted. It does two things.
 *
 * It tells Headquarters whether the phone is on Android Auto, which only something already running can know: CarConnection is
 * something to observe, and Google's docs name no manifest-declared wake-up for it. That's what lets car_say tell "in the car,
 * panel closed" from "not in the car". Reports go out on change, then every 2 minutes only while in the car.
 *
 * And its being there lets the panel ask for audio focus from behind another app: Android 15 refuses that to an app targeting
 * it unless it's on top or running a foreground service.
 *
 * It also hosts [PhoneMediaReader], which reports what the phone's music apps play, once Notification access is granted: it
 * needs something that stays running through Android Auto sessions and with the screen off, and this already does.
 *
 * Type connectedDevice, for the link to the car's head unit. It may start from BOOT_COMPLETED, unlike mediaPlayback or dataSync
 * on Android 15. Its prerequisite is met by the CHANGE_NETWORK_STATE permission in the manifest.
 */
class CarLinkService : Service() {
    private lateinit var reporter: PresenceReporter
    private lateinit var connection: LiveData<Int>

    /** What music apps on the phone play, for G.A.R.T.H.; inert until Notification access is granted. See [PhoneMediaReader]. */
    private lateinit var media: PhoneMediaReader
    private val main = Handler(Looper.getMainLooper())

    /** Car Songs: one "connected" event to HQ per drive (see [CarConnectGate]); HQ decides whether anything starts. */
    private val gate = CarConnectGate()
    private val announceConnected = Runnable { announceConnection() }
    private val observer = Observer<Int> { type ->
        Log.i(TAG, "car connection type $type")
        val projecting = type == CarConnection.CONNECTION_TYPE_PROJECTION
        reporter.changed(projecting)
        main.removeCallbacks(announceConnected)
        if (projecting) {
            // a moment for the car's own "start music automatically" to show itself, so HQ doesn't talk over it
            if (gate.connected(SystemClock.elapsedRealtime())) main.postDelayed(announceConnected, CONNECT_SETTLE_MILLIS)
        } else {
            gate.disconnected()
        }
    }

    override fun onCreate() {
        super.onCreate()
        val store = PairingStore(this)
        reporter = PresenceReporter(
            api = { store.load()?.let { HttpHqApi(it.url, it.credential) } },
            scheduler = MainThreadScheduler(),
            post = { task -> main.post { task() } },
        )
        connection = CarConnection(this).type
        connection.observeForever(observer)
        media = PhoneMediaReader(this)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        try {
            val notification = notification()
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(NOTIFICATION, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE)
            } else {
                startForeground(NOTIFICATION, notification)
            }
        } catch (e: RuntimeException) {
            Log.w(TAG, "Android wouldn't let the car link run in the foreground", e)
            stopSelf()
            return START_NOT_STICKY
        }
        reporter.refresh()
        media.refresh()
        return START_STICKY
    }

    override fun onDestroy() {
        main.removeCallbacks(announceConnected)
        media.stop()
        connection.removeObserver(observer)
        reporter.stop()
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    private fun announceConnection() {
        val audioMode = getSystemService(AudioManager::class.java)?.mode
        val inCall = audioMode == AudioManager.MODE_IN_CALL || audioMode == AudioManager.MODE_IN_COMMUNICATION || audioMode == AudioManager.MODE_RINGTONE
        val event = CarConnected(mediaPlaying = media.anythingPlaying(), inCall = inCall)
        val api = PairingStore(this).load()?.let { HttpHqApi(it.url, it.credential) } ?: return
        thread(name = "hq-car-connected") {
            val reply = try {
                api.connected(event)
            } catch (e: HqException) {
                Log.i(TAG, "HQ wasn't told about the connection: ${e.error}")
                return@thread
            }
            if (reply.wake) main.post { if (!media.hasSession(JELLYFIN)) media.wakeQuietly(JELLYFIN) }
        }
    }

    private fun notification(): Notification {
        val channel = NotificationChannel(CHANNEL, getString(R.string.link_channel), NotificationManager.IMPORTANCE_MIN)
        getSystemService(NotificationManager::class.java)?.createNotificationChannel(channel)
        return Notification.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_mic)
            .setContentTitle(getString(R.string.app_name))
            .setContentText(getString(R.string.link_notification))
            .setOngoing(true)
            .build()
    }

    /** After a restart or an update, the service starts itself again. Android allows this type from these broadcasts. */
    class Restart : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            if (intent.action == Intent.ACTION_BOOT_COMPLETED || intent.action == Intent.ACTION_MY_PACKAGE_REPLACED) start(context)
        }
    }

    companion object {
        private const val TAG = "GarthCar"
        private const val CHANNEL = "garth-car-link"
        private const val NOTIFICATION = 1
        private const val JELLYFIN = "org.jellyfin.mobile"
        private const val CONNECT_SETTLE_MILLIS = 8_000L

        /** Android may refuse from the background, and the panel works anyway without it; it just can't be called on or speak from behind. */
        fun start(context: Context) {
            try {
                context.startForegroundService(Intent(context, CarLinkService::class.java))
            } catch (e: IllegalStateException) {
                Log.w(TAG, "Android refused to start the car link", e) // ForegroundServiceStartNotAllowedException is one of these
            } catch (e: SecurityException) {
                Log.w(TAG, "Android refused to start the car link", e)
            }
        }
    }
}
