package com.headquarters.garth.car.voice

/**
 * Decides when the phone tells Headquarters "I've just connected to Android Auto", which is what starts Car Songs there: at most
 * once per drive, and at most once per [minGapMillis] even if the link drops and returns (a cable wiggle, a tunnel). Pure: the
 * caller passes the time. HQ holds its own copy of these rules, so a restarted app doesn't repeat itself, but this keeps the phone
 * from sending what would only be refused.
 */
class CarConnectGate(private val minGapMillis: Long = 10 * 60_000L) {
    private var inDrive = false
    private var lastSentAt: Long? = null

    /** The car connected at [nowMillis]. True means send the event now. */
    fun connected(nowMillis: Long): Boolean {
        if (inDrive) return false
        inDrive = true
        val last = lastSentAt
        if (last != null && nowMillis - last in 0 until minGapMillis) return false
        lastSentAt = nowMillis
        return true
    }

    /** The phone left Android Auto: the drive is over. */
    fun disconnected() {
        inDrive = false
    }
}

/** HQ's answer: [wake] means it is about to start Car Songs, so the phone should rouse the Jellyfin app if it has no media session yet. */
data class CarConnectedReply(val wake: Boolean)

/** What the phone knows when the car connects, for HQ to decide on: [mediaPlaying] by any app, [inCall] on a phone call. */
data class CarConnected(val mediaPlaying: Boolean, val inCall: Boolean) {
    fun toJson(): String = "{\"mediaPlaying\":$mediaPlaying,\"inCall\":$inCall}"
}
