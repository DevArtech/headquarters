package com.headquarters.garth.car.audio

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.media.ToneGenerator
import android.os.Handler
import android.os.Looper
import android.util.Log
import com.headquarters.garth.car.voice.AudioFocusGate
import com.headquarters.garth.car.voice.Cancellable
import com.headquarters.garth.car.voice.Scheduler
import com.headquarters.garth.car.voice.ToneCues

private const val TAG = "GarthCar"

class MainThreadScheduler : Scheduler {
    private val handler = Handler(Looper.getMainLooper())

    override fun schedule(delayMillis: Long, task: () -> Unit): Cancellable {
        val runnable = Runnable(task)
        handler.postDelayed(runnable, delayMillis)
        return Cancellable { handler.removeCallbacks(runnable) }
    }
}

/**
 * Exclusive transient focus, as the car microphone guide requires before recording. It pauses the
 * operator's music for the turn, which is what they want.
 */
class AndroidAudioFocus(context: Context) : AudioFocusGate {
    private val audioManager = context.getSystemService(AudioManager::class.java)
    private var request: AudioFocusRequest? = null

    override fun acquire(onLost: () -> Unit): Boolean {
        val attributes = AudioAttributes.Builder()
            .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
            .setUsage(AudioAttributes.USAGE_ASSISTANT)
            .build()
        val newRequest = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_EXCLUSIVE)
            .setAudioAttributes(attributes)
            .setOnAudioFocusChangeListener { change ->
                if (change == AudioManager.AUDIOFOCUS_LOSS || change == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT) {
                    onLost()
                }
            }
            .build()
        val granted = audioManager?.requestAudioFocus(newRequest) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED
        request = if (granted) newRequest else null
        return granted
    }

    override fun release() {
        request?.let { audioManager?.abandonAudioFocusRequest(it) }
        request = null
    }
}

/** One beep when listening starts, two when it stops. A failure here must not stop the panel. */
class ToneGeneratorCues : ToneCues {
    private val tones: ToneGenerator? = try {
        ToneGenerator(AudioManager.STREAM_MUSIC, 80)
    } catch (e: RuntimeException) {
        Log.w(TAG, "No tone generator, cues will be silent", e)
        null
    }

    override fun listeningStarted() {
        tones?.startTone(ToneGenerator.TONE_PROP_BEEP, 150)
    }

    override fun listeningStopped() {
        tones?.startTone(ToneGenerator.TONE_PROP_BEEP2, 250)
    }

    fun close() {
        tones?.release()
    }
}
