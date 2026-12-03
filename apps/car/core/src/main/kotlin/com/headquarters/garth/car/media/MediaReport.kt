package com.headquarters.garth.car.media

/**
 * The body of POST /api/car/media. Exactly this and nothing else leaves the phone about what's playing: the app's package and
 * name, the title, artist and album, the length, the playback state, a position anchor, the queue's titles and ids, and the
 * names of the controls the app offers. Never a notification, never audio.
 *
 * The anchor: [positionMs] was the position [ageMs] before this was sent, worked out with elapsedRealtime, which a clock
 * change on the phone can't disturb. Headquarters measures from its own clock, so the two clocks need not agree. [anchorEpochMs]
 * is the same instant on the phone's wall clock, for the record; Headquarters doesn't depend on it.
 */
object MediaReport {
    const val MAX_QUEUE = 500
    const val MAX_TEXT = 160
    private const val MAX_WINDOW_BEHIND = 100

    /** Which queue entries are sent: all of them up to [MAX_QUEUE], else that many around the playing one. */
    data class QueueWindow(val offset: Int, val entries: List<QueueEntry>, val total: Int)

    fun window(queue: List<QueueEntry>, activeId: Long?): QueueWindow {
        if (queue.size <= MAX_QUEUE) return QueueWindow(0, queue, queue.size)
        val at = activeId?.let { id -> queue.indexOfFirst { it.id == id } } ?: -1
        val start = (if (at < 0) 0 else at - MAX_WINDOW_BEHIND).coerceIn(0, queue.size - MAX_QUEUE)
        return QueueWindow(start, queue.subList(start, start + MAX_QUEUE), queue.size)
    }

    /** A short key that changes when the queue's ids or titles do, so a heartbeat needn't carry the queue again. FNV-1a, 64 bits. */
    fun queueKey(queue: List<QueueEntry>, activeId: Long?): String {
        var h = -3750763034362895579L
        fun mix(s: String) {
            for (c in s) {
                h = (h xor c.code.toLong()) * 1099511628211L
            }
            h = (h xor 0x1F) * 1099511628211L
        }
        // the playing item isn't part of the key: moving through the queue sends only the id, not the list again
        for (q in queue) {
            mix(q.id.toString())
            mix(q.title)
        }
        return java.lang.Long.toHexString(h) + "-" + queue.size
    }

    /**
     * [info] null means no session is chosen. [access] is whether the phone's Notification access is granted: false sends no
     * session at all. [includeQueue]: false sends the key only, as HQ already holds that queue.
     */
    fun toJson(info: SessionInfo?, access: Boolean, epochNowMs: Long, sentElapsedMs: Long, rttMs: Long?, includeQueue: Boolean): String {
        val o = Json()
        o.raw("access", access.toString())
        if (rttMs != null) o.raw("rttMs", rttMs.coerceIn(0, 60_000).toString())
        // what this app's command link takes beyond the media controls, so HQ never sends an older app a command it would drop
        o.raw("features", MediaCommand.FEATURES.joinToString(",", "[", "]") { "\"$it\"" })
        if (info == null || !access) {
            o.raw("session", "null")
            return o.done()
        }
        val s = Json()
        s.str("package", info.pkg)
        s.str("app", info.app)
        info.title?.let { s.str("title", it) }
        info.artist?.let { s.str("artist", it) }
        info.album?.let { s.str("album", it) }
        info.durationMs?.let { if (it > 0) s.raw("durationMs", it.toString()) }
        s.str("playback", PlaybackStates.map(info.playbackState).wire)
        val position = info.positionNowMs()
        if (position != null) {
            val age = (sentElapsedMs - info.nowElapsedMs).coerceIn(0, 10_000)
            s.raw("positionMs", position.toString())
            s.raw("ageMs", age.toString())
            s.raw("anchorEpochMs", (epochNowMs - age).toString())
        }
        s.raw("speed", if (info.speed.isFinite()) info.speed.toString() else "1.0")
        s.raw("can", info.actions.let { "[" + MediaActions.names(it).joinToString(",") { n -> "\"$n\"" } + "]" })
        val w = window(info.queue, info.activeQueueId)
        s.str("queueKey", queueKey(info.queue, info.activeQueueId))
        s.raw("queueTotal", w.total.toString())
        s.raw("queueOffset", w.offset.toString())
        info.activeQueueId?.let { s.raw("queueId", it.toString()) }
        info.diag?.bounded()?.let { d ->
            val j = Json()
            j.raw("actionBits", d.actionBits.coerceAtLeast(0).toString())
            j.raw("customActions", d.customActions.joinToString(",", "[", "]") { (a, n) -> Json().apply { str("action", a); str("name", n) }.done() })
            j.raw("extras", d.extras.joinToString(",", "[", "]") { Json.quote(it) })
            d.shuffleMode?.let { j.raw("shuffleMode", it.toString()) }
            d.repeatMode?.let { j.raw("repeatMode", it.toString()) }
            d.compat?.let { j.str("compat", it) }
            s.raw("diag", j.done())
        }
        if (includeQueue) {
            s.raw(
                "queue",
                w.entries.joinToString(",", "[", "]") { q ->
                    Json().apply {
                        raw("id", q.id.toString())
                        str("title", q.title)
                        q.subtitle?.let { str("sub", it) }
                    }.done()
                },
            )
        }
        o.raw("session", s.done())
        return o.done()
    }

    /** A tiny JSON object writer: strings are escaped and cut to [MAX_TEXT] characters. */
    private class Json {
        private val sb = StringBuilder("{")
        private var first = true

        private fun key(k: String) {
            if (!first) sb.append(',')
            first = false
            sb.append('"').append(k).append("\":")
        }

        fun raw(k: String, v: String) {
            key(k)
            sb.append(v)
        }

        fun str(k: String, v: String) {
            key(k)
            sb.append(quote(v))
        }

        fun done(): String = sb.append('}').toString()

        companion object {
            /** [v] as a JSON string, escaped and cut to [MAX_TEXT] characters. */
            fun quote(v: String): String {
                val sb = StringBuilder("\"")
                for (c in v.take(MAX_TEXT)) {
                    when {
                        c == '"' -> sb.append("\\\"")
                        c == '\\' -> sb.append("\\\\")
                        c == '\n' -> sb.append("\\n")
                        c == '\r' -> sb.append("\\r")
                        c == '\t' -> sb.append("\\t")
                        c < ' ' -> sb.append(String.format("\\u%04x", c.code))
                        else -> sb.append(c)
                    }
                }
                return sb.append('"').toString()
            }
        }
    }
}
