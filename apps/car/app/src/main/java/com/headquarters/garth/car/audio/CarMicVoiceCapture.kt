package com.headquarters.garth.car.audio

import android.annotation.SuppressLint
import android.os.Handler
import android.os.Looper
import android.util.Log
import androidx.car.app.CarContext
import androidx.car.app.media.CarAudioRecord
import com.headquarters.garth.car.CarTrace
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
 *
 * It keeps recording with the panel hidden. Google doesn't say what the car's mic does then, so every way it could go is
 * traced: the read ending, the read throwing, the read blocking, and the levels each second, which show a mic gone to zeros.
 */
class CarMicVoiceCapture(private val carContext: CarContext) : VoiceCapture {
    private val main = Handler(Looper.getMainLooper())
    private var stopRequested: AtomicBoolean? = null
    private var reader: Thread? = null
    private var open: CarAudioRecord? = null

    @Volatile private var panelHidden = false

    override fun panelHidden(hidden: Boolean) {
        panelHidden = hidden
    }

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
        open = record
        reader = thread(name = "car-mic") {
            val detector = EndOfSpeechDetector()
            try {
                record.startRecording()
                val buffer = ByteArray(CarAudioRecord.AUDIO_CONTENT_BUFFER_SIZE)
                while (!stop.get()) {
                    val read = record.read(buffer, 0, buffer.size)
                    if (read < 0) {
                        // The host says the mic ended, or the operator dismissed it on the car screen.
                        CarTrace.line("the host ended the mic (read $read), panel hidden $panelHidden")
                        main.post { sink.onSpeechEnded() }
                        break
                    }
                    if (read == 0) {
                        // nothing to count, and the controller's watch deals with this going on for long
                        Thread.sleep(EMPTY_READ_MILLIS)
                        continue
                    }
                    sink.onAudio(buffer, read)
                    detector.holdDropouts = panelHidden
                    val verdict = detector.feed(buffer, read)
                    detector.levelsEverySecond()?.let { CarTrace.line(if (panelHidden) "mic while hidden: $it" else "mic: $it") }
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
                if (!stop.get()) CarTrace.line("mic read failed: ${e.javaClass.simpleName}, panel hidden $panelHidden")
                main.post { sink.onFailed(TurnError.MIC_FAILED) }
            } finally {
                // Levels only, for tuning against road noise: never audio or words.
                CarTrace.line("mic closed: loudest window rms ${"%.4f".format(detector.peakRms)}, speech heard ${detector.heardSpeech}, silenced ${detector.silenced}, threshold ${"%.4f".format(detector.threshold)}, short bursts ignored ${detector.ignoredBursts}")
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
        val stuck = reader ?: return
        val record = open ?: return
        // A read that never returns would leave the mic open. Stopping from here makes it throw, which is fine once nobody wants it.
        main.postDelayed({
            if (stuck.isAlive) {
                CarTrace.line("the mic's read was stuck; closing it")
                try {
                    record.stopRecording()
                } catch (e: RuntimeException) {
                    Log.w(TAG, "Car microphone didn't stop cleanly", e)
                }
            }
        }, STUCK_READ_MILLIS)
    }

    private companion object {
        const val TAG = "GarthCar"
        const val EMPTY_READ_MILLIS = 10L
        const val STUCK_READ_MILLIS = 2_000L
    }
}
