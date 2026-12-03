package com.headquarters.garth.car.voice

/** How a clip's samples went to the speaker. */
enum class WriteOutcome { WRITTEN, STOPPED, STALLED, REFUSED }

/**
 * Writes [total] samples through [write], which takes what it can from an offset and returns how many, 0 while it's full, or
 * less than 0 if it refuses them. A speaker that takes nothing for [stallMillis] while not [paused] has stalled, and the
 * caller drops it, so the focus isn't held for good by a clip that will never finish. Time paused counts for nothing: a track
 * held for the camera is meant to take nothing.
 */
fun writeWithProgress(
    total: Int,
    write: (from: Int) -> Int,
    paused: () -> Boolean,
    stopped: () -> Boolean,
    sleep: (Long) -> Unit = { Thread.sleep(it) },
    stallMillis: Long = 3_000,
    stepMillis: Long = 10,
): WriteOutcome {
    var at = 0
    var idle = 0L
    while (at < total) {
        if (stopped()) return WriteOutcome.STOPPED
        val n = write(at)
        when {
            n > 0 -> {
                at += n
                idle = 0
            }
            n == 0 -> {
                if (!paused()) {
                    idle += stepMillis
                    if (idle >= stallMillis) return WriteOutcome.STALLED
                }
                sleep(stepMillis)
            }
            else -> return WriteOutcome.REFUSED
        }
    }
    return WriteOutcome.WRITTEN
}

/**
 * Says [text] in a voice that can't hold its place, the phone's own: cut off by a lend, the camera say, it's said again from
 * the start once the lend is over, rather than carry on into a muted car. [speak] returns true once said, or false if
 * [interrupted] cut it off. The controller's limit on a lend, two minutes, ends a wait that would never end by stopping the
 * reply. True if it was said.
 */
fun sayWhole(
    text: String,
    paused: () -> Boolean,
    stopped: () -> Boolean,
    waitWhilePaused: () -> Unit,
    speak: (text: String, interrupted: () -> Boolean) -> Boolean,
): Boolean {
    while (!stopped()) {
        waitWhilePaused()
        if (stopped()) return false
        if (speak(text) { paused() || stopped() }) return true
    }
    return false
}
