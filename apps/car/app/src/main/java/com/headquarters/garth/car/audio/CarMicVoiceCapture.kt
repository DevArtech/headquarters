package com.headquarters.garth.car.audio

import android.annotation.SuppressLint
import android.os.Handler
import android.os.Looper
import android.util.Log
import androidx.car.app.CarContext
import androidx.car.app.media.CarAudioRecord
import com.headquarters.garth.car.voice.CaptureSink
import com.headquarters.garth.car.voice.VoiceCapture
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.concurrent.thread

/**
 * The real microphone, through the car's own mic. NOT used in phase 1: GarthSession wires in
 * FakeVoiceCapture. Audio is 16 kHz 16-bit PCM (CarAudioRecord.AUDIO_CONTENT_MIME).
 *
 * To turn it on: add RECORD_AUDIO to the manifest, request it with carContext.requestPermissions
 * (the host refuses to ask while driving, so that's a parked step), then swap it in.
 * VoiceController already holds audio focus before calling start, as the guide requires.
 */
class CarMicVoiceCapture(private val carContext: CarContext) : VoiceCapture {
    private val main = Handler(Looper.getMainLooper())
    private var stopRequested: AtomicBoolean? = null

    @SuppressLint("MissingPermission") // the permission arrives with the phase that wires this in
    override fun start(sink: CaptureSink) {
        // A flag per recording, so a slow old reader can't be revived by a new start.
        val stop = AtomicBoolean(false)
        stopRequested = stop
        val record = CarAudioRecord.create(carContext)
        thread(name = "car-mic") {
            try {
                record.startRecording()
                val buffer = ByteArray(CarAudioRecord.AUDIO_CONTENT_BUFFER_SIZE)
                while (!stop.get()) {
                    val read = record.read(buffer, 0, buffer.size)
                    if (read < 0) {
                        // The host says the mic ended, or the operator dismissed it on the car screen.
                        main.post { sink.onSpeechEnded() }
                        break
                    }
                    sink.onAudio(buffer, read)
                }
            } catch (e: RuntimeException) {
                Log.w("GarthCar", "Car microphone failed", e)
                main.post { sink.onFailed() }
            } finally {
                // Stopped here, not in stop(): read() throws if another thread stops the record first.
                try {
                    record.stopRecording()
                } catch (e: RuntimeException) {
                    Log.w("GarthCar", "Car microphone didn't stop cleanly", e)
                }
            }
        }
    }

    override fun stop() {
        stopRequested?.set(true)
    }
}
