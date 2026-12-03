package com.headquarters.garth.car.voice

/**
 * The phone's voice's utterances and whose each is: a reply's playback, or the error words. So words queued for a reply
 * that has since been stopped are never started, and one owner's stop can't cut off another's words. The engine says one
 * thing at a time, the latest, so it's stopped only if what it's saying is the owner's. Use on the main thread only.
 */
class Utterances(private val stopEngine: () -> Unit) {
    private class Entry(val owner: Any, val onDone: () -> Unit)

    private val entries = mutableMapOf<String, Entry>()
    private var saying: String? = null
    private var next = 0

    /**
     * An id for [owner]'s words, which the caller then gives the engine. Null, and nothing at all is said, if [current] is
     * false: the turn they were for has gone, as when Talk came first. [onDone] then never runs, as after a stop.
     */
    fun begin(owner: Any, current: Boolean, onDone: () -> Unit): String? {
        if (!current) return null
        val id = "garth-${next++}"
        entries[id] = Entry(owner, onDone)
        saying = id
        return id
    }

    /** The engine is done with [id], however it ended. Its [begin]'s onDone runs, unless it was stopped. */
    fun finish(id: String) {
        if (saying == id) saying = null
        entries.remove(id)?.onDone?.invoke()
    }

    /** Too long without a word from the engine: it's stopped, if it's still on these words, and they count as done. */
    fun expire(id: String) {
        if (id !in entries) return
        if (saying == id) {
            saying = null
            stopEngine()
        }
        finish(id)
    }

    /** Stops [owner]'s words only. Their callbacks are forgotten, and the engine stops only if it's saying one of them. */
    fun stop(owner: Any) {
        val mine = entries.filterValues { it.owner === owner }.keys
        mine.forEach { entries.remove(it) }
        val current = saying
        if (current != null && current in mine) {
            saying = null
            stopEngine()
        }
    }

    /** Everything, for good: the session is over. */
    fun stopAll() {
        entries.clear()
        saying = null
        stopEngine()
    }
}
