package com.headquarters.garth.car

import android.os.Handler
import android.os.HandlerThread
import android.util.Log
import com.headquarters.garth.car.voice.CarLinkApi

/**
 * What the car's host did and when, sent to Headquarters as well as the log, because the phone has no cable to a computer while
 * it's in the car. Only lifecycle, sizes, taps, audio focus, voice states and mic levels go through here, never anything said.
 */
object CarTrace {
    private const val TAG = "GarthCar"
    private const val SEND_AFTER_MILLIS = 3_000L
    private const val BATCH = 50
    private const val KEEP = 300

    private val waiting = ArrayDeque<String>()
    @Volatile private var api: () -> CarLinkApi? = { null }
    private val handler by lazy { Handler(HandlerThread("car-trace").apply { start() }.looper) }

    fun sendWith(link: () -> CarLinkApi?) {
        api = link
    }

    fun line(text: String) {
        Log.i(TAG, text)
        val stamped = "${System.currentTimeMillis()} $text"
        synchronized(waiting) {
            waiting.addLast(stamped)
            while (waiting.size > KEEP) waiting.removeFirst()
        }
        handler.removeCallbacksAndMessages(null)
        handler.postDelayed(::send, SEND_AFTER_MILLIS)
    }

    /** What fails stays for the next line to carry. A diagnostic is never worth a retry loop in a car. */
    private fun send() {
        val batch = synchronized(waiting) { waiting.take(BATCH) }
        if (batch.isEmpty()) return
        try {
            (api() ?: return).trace(batch)
            val more = synchronized(waiting) {
                repeat(batch.size) { waiting.removeFirstOrNull() }
                waiting.isNotEmpty()
            }
            if (more) handler.post(::send)
        } catch (e: Exception) {
            Log.i(TAG, "couldn't send the trace: ${e.javaClass.simpleName}")
        }
    }
}
