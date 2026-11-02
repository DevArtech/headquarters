package com.headquarters.garth.car.audio

import android.annotation.SuppressLint
import android.os.Handler
import android.os.Looper
import android.util.Log
import androidx.car.app.CarContext
import androidx.car.app.media.CarAudioRecord
import com.headquarters.garth.car.voice.CaptureSink
import com.headquarters.garth.car.voice.EndOfSpeechDetector
import com.headquarters.garth.car.voice.TurnError
import com.headquarters.garth.car.voice.VoiceCapture
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.concurrent.thread

/**
 * The real microphone, through the car's own mic: 16 kHz 16-bit PCM (CarAudioRecord.AUDIO_CONTENT_MIME). The recording ends
 * by the same rules as in the browser (EndOfSpeechDetector), or when Talk is tapped. The session checks RECORD_AUDIO before
 * a turn starts, and VoiceController already holds audio focus before calling start, as the guide requires.
 */
class CarMicVoiceCapture(private val carContext: CarContext) : VoiceCapture {
    private val main = Handler(Looper.getMainLooper())
    private var stopRequested: AtomicBoolean? = null

    @SuppressLint("MissingPermission") // checked in GarthSession's preflight; if it goes, startRecording throws and that's handled below
    override fun start(sink: CaptureSink) {
        // A flag per recording, so a slow old reader can't be revived by a new start.
        val stop = AtomicBoolean(false)
        stopRequested = stop
        val record = try {
            CarAudioRecord.create(carContext)
        } catch (e: RuntimeException) {
            Log.w(TAG, "No car microphone", e)
            sink.onFailed(TurnError.MIC_FAILED)
            return
        }
        thread(name = "car-mic") {
            val detector = EndOfSpeechDetector()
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
                    val verdict = detector.feed(buffer, read)
                    if (verdict == EndOfSpeechDetector.Verdict.SPEECH_ENDED) {
                        main.post { sink.onSpeechEnded() }
                        break
                    }
                    if (verdict == EndOfSpeechDetector.Verdict.NO_SPEECH) {
                        main.post { sink.onFailed(TurnError.NO_SPEECH) }
                        break
                    }
                }
            } catch (e: SecurityException) {
                Log.w(TAG, "The microphone permission is gone")
                main.post { sink.onFailed(TurnError.NO_MIC_PERMISSION) }
            } catch (e: RuntimeException) {
                Log.w(TAG, "Car microphone failed", e)
                main.post { sink.onFailed(TurnError.MIC_FAILED) }
            } finally {
                // Levels only, for tuning against road noise: never audio or words.
                Log.i(TAG, "mic closed: loudest window rms ${"%.4f".format(detector.peakRms)}, speech heard ${detector.heardSpeech}, threshold ${EndOfSpeechDetector.SPEECH_RMS}")
                // Stopped here, not in stop(): read() throws if another thread stops the record first.
                try {
                    record.stopRecording()
                } catch (e: RuntimeException) {
                    Log.w(TAG, "Car microphone didn't stop cleanly", e)
                }
            }
        }
    }

    override fun stop() {
        stopRequested?.set(true)
    }

    private companion object {
        const val TAG = "GarthCar"
    }
}
