package com.headquarters.garth.car

import android.Manifest
import android.app.PendingIntent
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.Log
import androidx.car.app.notification.CarAppExtender
import androidx.car.app.notification.CarNotificationManager
import androidx.car.app.notification.CarPendingIntent
import androidx.core.app.NotificationChannelCompat
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import com.headquarters.garth.car.voice.Announcement
import com.headquarters.garth.car.voice.AnnouncementOutcome
import com.headquarters.garth.car.voice.AnnouncementPort
import com.headquarters.garth.car.voice.AnnouncementStream
import com.headquarters.garth.car.voice.CarLinkApi
import com.headquarters.garth.car.voice.HqException
import com.headquarters.garth.car.voice.ReplyAudio
import com.headquarters.garth.car.voice.StreamedReply
import com.headquarters.garth.car.voice.WavClip
import kotlin.concurrent.thread

/**
 * An announcement's way out: G.A.R.T.H.'s voice, as in a reply, or the car's own notification if Android won't give it the
 * audio. Android 15 refuses audio focus to an app targeting it that's neither on top nor running a foreground service, which
 * is one reason for [CarLinkService]. Tapping the notification opens the panel, and that's all it does.
 */
class CarAnnouncer(
    private val context: Context,
    private val api: () -> CarLinkApi?,
    private val stream: AnnouncementStream,
) : AnnouncementPort {
    private val main = Handler(Looper.getMainLooper())

    override fun prepare(text: String, onReady: (ReplyAudio?) -> Unit) {
        thread(name = "announcement-voice") {
            val reply = api()?.let { client ->
                val clip = try {
                    WavClip.parse(client.speech(text))
                } catch (_: HqException) {
                    null
                }
                StreamedReply().apply {
                    // the phone's own voice if Kokoro can't, as in a reply
                    add(if (clip != null) StreamedReply.Part.Clip(clip) else StreamedReply.Part.Words(text))
                    finish()
                }
            }
            main.post { onReady(reply) }
        }
    }

    override fun report(id: Long, outcome: AnnouncementOutcome) = stream.report(id, outcome)

    override fun showOnCar(announcement: Announcement): Boolean {
        if (Build.VERSION.SDK_INT >= 33 && context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            Log.w(TAG, "No notification permission, so an announcement couldn't be shown")
            return false
        }
        return try {
            val manager = CarNotificationManager.from(context)
            manager.createNotificationChannel(
                NotificationChannelCompat.Builder(CHANNEL, NotificationManagerCompat.IMPORTANCE_HIGH)
                    .setName(context.getString(R.string.announcement_channel))
                    .build(),
            )
            val title = context.getString(R.string.app_name)
            val open = CarPendingIntent.getCarApp(
                context,
                0,
                Intent(Intent.ACTION_VIEW).setComponent(ComponentName(context, GarthCarAppService::class.java)),
                PendingIntent.FLAG_UPDATE_CURRENT,
            )
            manager.notify(
                announcement.id.hashCode(),
                NotificationCompat.Builder(context, CHANNEL)
                    .setSmallIcon(R.drawable.ic_mic)
                    .setContentTitle(title)
                    .setContentText(announcement.text)
                    .setVisibility(NotificationCompat.VISIBILITY_PRIVATE) // the phone may be locked in someone's hand
                    .setAutoCancel(true)
                    .extend(
                        CarAppExtender.Builder()
                            .setSmallIcon(R.drawable.ic_mic)
                            .setContentTitle(title)
                            .setContentText(announcement.text)
                            .setContentIntent(open)
                            .setImportance(NotificationManagerCompat.IMPORTANCE_HIGH)
                            .build(),
                    ),
            )
            true
        } catch (e: RuntimeException) {
            Log.w(TAG, "Couldn't show an announcement on the car", e)
            false
        }
    }

    private companion object {
        const val TAG = "GarthCar"
        const val CHANNEL = "garth-announcements"
    }
}
