package com.headquarters.garth.car.voice

import java.net.URI
import java.util.UUID
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

/** Where Headquarters is. Only HTTPS on a tailnet name: the credential must never travel anywhere else, or in the clear. */
object HqAddress {
    fun allowed(url: String): Boolean {
        val uri = try {
            URI(url)
        } catch (_: Exception) {
            return false
        }
        return uri.scheme == "https" &&
            uri.rawUserInfo == null &&
            uri.host?.lowercase()?.endsWith(".ts.net") == true &&
            uri.rawQuery == null &&
            uri.rawFragment == null &&
            (uri.rawPath.isNullOrEmpty() || uri.rawPath == "/")
    }
}

/** What's on screen when the operator pairs: garth-car://pair?url=…&code=… */
data class PairingLink(val url: String, val code: String) {
    companion object {
        private val CODE = Regex("^[A-Z0-9]{10}$")

        /** Null unless it's a well-formed link to an allowed address. */
        fun parse(text: String): PairingLink? {
            val uri = try {
                URI(text.trim())
            } catch (_: Exception) {
                return null
            }
            if (uri.scheme != "garth-car" || uri.host != "pair") return null
            val query = (uri.rawQuery ?: return null).split("&").associate {
                it.substringBefore("=") to java.net.URLDecoder.decode(it.substringAfter("=", ""), "UTF-8")
            }
            val url = query["url"]?.trimEnd('/') ?: return null
            val code = query["code"] ?: return null
            return if (HqAddress.allowed(url) && CODE.matches(code)) PairingLink(url, code) else null
        }
    }
}

/**
 * A frame of a turn's reply stream (GET /api/car/replies): its state, perhaps a sentence to say. [quiet] on the end frame: the turn
 * said nothing on purpose (a song change, where a reply would pause the music), so it ends without a word, not as no answer.
 */
data class ReplyFrame(val seq: Int, val state: String, val say: String? = null, val done: Boolean = false, val spoke: Boolean = false, val quiet: Boolean = false)

class HqException(val error: TurnError, message: String = error.name) : Exception(message)

/** One turn's use of Headquarters. Every call blocks, and fails with [HqException]; [abort] ends any of them, from any thread. */
interface HqApi {
    fun transcribe(float32: ByteArray): String
    fun say(text: String, messageId: String, cutOff: Boolean)

    /** The words of a button tapped on a panel, which HQ tells G.A.R.T.H. were tapped rather than heard. */
    fun sayTapped(text: String, messageId: String, cutOff: Boolean) = say(text, messageId, cutOff)

    /** Blocks until the stream ends. [onEvent] gets each frame, or null for a keep-alive, and returns false to stop reading. */
    fun replies(messageId: String, since: Int, onEvent: (ReplyFrame?) -> Boolean)
    fun speech(text: String): ByteArray
    fun abort()
}

/** The reply, as it arrives: sentences of G.A.R.T.H.'s voice, or words for the phone's own voice if Kokoro couldn't make them. */
class StreamedReply : ReplyAudio {
    sealed interface Part {
        class Clip(val clip: WavClip) : Part
        class Words(val text: String) : Part
    }

    sealed interface Next {
        class Play(val part: Part) : Next
        data object End : Next
        class Failed(val error: TurnError) : Next
    }

    private val queue = LinkedBlockingQueue<Next>()

    @Volatile private var lastWords = ""
    override val endsOnQuestion: Boolean get() = endsOnQuestion(lastWords)

    /** The sentence just added, as it was written: a clip of it has no words to look at. */
    fun said(sentence: String) {
        lastWords = sentence
    }

    fun add(part: Part) = queue.add(Next.Play(part))
    fun finish() = queue.add(Next.End)
    fun fail(error: TurnError) = queue.add(Next.Failed(error))

    /** The next thing to do. A silence longer than [waitMillis] ends the reply, rather than hold the operator's music paused. */
    fun next(waitMillis: Long): Next = queue.poll(waitMillis, TimeUnit.MILLISECONDS) ?: Next.End

    /** As [next], but null if nothing comes within [waitMillis]. */
    fun nextOrNull(waitMillis: Long): Next? = queue.poll(waitMillis, TimeUnit.MILLISECONDS)

    /**
     * The next thing to play, or null for a gap: everything written has been heard, by the player's own count of frames
     * still to play, and nothing more has come. Time [paused], with the camera up say, counts for nothing, as what's held is
     * still to be heard. A count that stops moving while playing, a stuck track, is a gap after [stuckMillis], but only once
     * [dropStuck] has thrown away what it still holds: once the focus goes, nothing may play until it's asked for again.
     * Null too once [stopped].
     */
    fun nextOrGap(
        paused: () -> Boolean,
        unheardFrames: () -> Long,
        stopped: () -> Boolean,
        dropStuck: () -> Unit,
        pollMillis: Long = 20,
        stuckMillis: Long = 2_000,
    ): Next? {
        var last = -1L
        var still = 0L
        while (!stopped()) {
            nextOrNull(pollMillis)?.let { return it }
            if (paused()) continue
            val unheard = unheardFrames()
            if (unheard <= 0) return null
            if (unheard == last) still += pollMillis else still = 0
            last = unheard
            if (still >= stuckMillis) {
                dropStuck()
                return null
            }
        }
        return null
    }

    /**
     * After a gap: what comes within [waitMillis], or [Next.End] if nothing does. Time [paused] doesn't count, so the camera
     * taking the audio in a gap gets the reply's full two minutes to come back. Null once [stopped], at once.
     */
    fun nextAfterGap(waitMillis: Long, paused: () -> Boolean, stopped: () -> Boolean, pollMillis: Long = 50): Next? {
        var waited = 0L
        while (!stopped()) {
            nextOrNull(pollMillis)?.let { return it }
            if (paused()) continue
            waited += pollMillis
            if (waited >= waitMillis) return Next.End
        }
        return null
    }
}

/**
 * The whole trip to Headquarters: the words heard, the message, the reply's stream, the voice. Each turn has its own [HqApi],
 * so cancelling one can't disturb the next. Sending carries a messageId, so a send that may have got through can be repeated.
 */
class HqTurnBackend(
    private val api: () -> HqApi?,
    private val post: (() -> Unit) -> Unit,
    private val spawn: (() -> Unit) -> Unit = { thread(name = "hq-turn", block = it) },
    private val pause: (Long) -> Unit = { Thread.sleep(it) },
    private val now: () -> Long = System::currentTimeMillis,
    private val newId: () -> String = { UUID.randomUUID().toString() },
    private val firstWordsMillis: Long = 90_000,
) : TurnBackend {
    private class Turn(val listener: TurnListener, val cutOff: Boolean, val typed: String? = null) {
        val recording = Float32Recording()
        val speech = EndOfSpeechDetector()

        @Volatile var cancelled = false
        @Volatile var client: HqApi? = null
    }

    @Volatile private var current: Turn? = null

    override fun begin(listener: TurnListener, cutOff: Boolean) {
        current = Turn(listener, cutOff)
    }

    override fun typed(listener: TurnListener, cutOff: Boolean, words: String) {
        val t = Turn(listener, cutOff, words)
        current = t
        spawn { run(t) }
    }

    override fun audio(pcm: ByteArray, length: Int) {
        val t = current ?: return
        t.recording.add(pcm, length)
        synchronized(t.speech) { t.speech.feed(pcm, length) }
    }

    override fun audioEnded() {
        val t = current ?: return
        spawn { run(t) }
    }

    override fun cancel() {
        val t = current ?: return
        current = null
        t.cancelled = true
        t.client?.abort()
    }

    private fun tell(t: Turn, what: TurnListener.() -> Unit) = post { if (!t.cancelled) t.listener.what() }

    private fun run(t: Turn) {
        var reply: StreamedReply? = null
        try {
            if (t.typed == null && !synchronized(t.speech) { t.speech.heardSpeech }) throw HqException(TurnError.NO_SPEECH)
            val client = api() ?: throw HqException(TurnError.NOT_PAIRED)
            t.client = client
            if (t.cancelled) return client.abort()

            val words = t.typed?.trim() ?: reliably(t) { client.transcribe(t.recording.bytes()) }.trim()
            if (words.none { it.isLetterOrDigit() }) throw HqException(TurnError.NO_SPEECH)
            tell(t) { onTranscript() }

            val id = newId()
            reliably(t) { if (t.typed != null) client.sayTapped(words, id, t.cutOff) else client.say(words, id, t.cutOff) }

            val deadline = now() + firstWordsMillis
            var seen = 0
            var finished = false
            var quiet = false
            var lostConnections = 0
            while (!finished && !t.cancelled) {
                try {
                    client.replies(id, seen) { frame ->
                        lostConnections = 0
                        if (t.cancelled) return@replies false
                        if (frame == null) {
                            // a keep-alive: HQ is there, but the operator can't wait for ever with their music paused
                            if (reply == null && now() > deadline) throw HqException(TurnError.TOO_SLOW)
                            return@replies true
                        }
                        if (frame.seq <= seen) return@replies true
                        seen = frame.seq
                        frame.say?.takeIf { it.isNotBlank() }?.let { sentence ->
                            val part = voiced(client, sentence)
                            val started = reply
                            if (started != null) {
                                started.said(sentence)
                                started.add(part)
                            } else {
                                val first = StreamedReply().also { it.said(sentence); it.add(part) }
                                reply = first
                                tell(t) { onReply(first) }
                            }
                        }
                        if (frame.done) {
                            finished = true
                            quiet = frame.quiet
                            return@replies false
                        }
                        if (reply == null && now() > deadline) throw HqException(TurnError.TOO_SLOW)
                        true
                    }
                } catch (e: HqException) {
                    // the connection dropped; carry on from the last frame seen. HQ having lost the turn is another matter.
                    if (e.error != TurnError.HQ_UNREACHABLE || t.cancelled) throw e
                    if (++lostConnections > RETRIES) throw e
                    pause(RETRY_MILLIS * lostConnections)
                    continue
                }
                // it ended with no end frame, so something in between closed it: try again, but not for ever
                if (!finished && !t.cancelled) {
                    if (reply == null && now() > deadline) throw HqException(TurnError.TOO_SLOW)
                    if (++lostConnections > RETRIES) throw HqException(TurnError.HQ_UNREACHABLE)
                    pause(RETRY_MILLIS * lostConnections)
                }
            }
            if (t.cancelled) return
            val started = reply
            when {
                started != null -> started.finish()
                quiet -> tell(t) { onQuiet() }
                else -> throw HqException(TurnError.NO_ANSWER)
            }
        } catch (e: HqException) {
            if (t.cancelled) return
            val started = reply
            if (started != null) started.fail(e.error) else tell(t) { onFailed(e.error) }
        }
    }

    /** G.A.R.T.H.'s voice for this sentence. If Kokoro can't, the phone's own voice says it, because the reply matters more than whose voice it's in. */
    private fun voiced(client: HqApi, sentence: String): StreamedReply.Part {
        val clip = try {
            WavClip.parse(client.speech(sentence))
        } catch (e: HqException) {
            if (e.error == TurnError.NOT_PAIRED) throw e
            null
        }
        return if (clip != null) StreamedReply.Part.Clip(clip) else StreamedReply.Part.Words(sentence)
    }

    /** A call that's safe to repeat, repeated if Headquarters can't be reached: a blip in the car shouldn't cost the turn. */
    private fun <T> reliably(t: Turn, call: () -> T): T {
        var attempt = 0
        while (true) {
            try {
                return call()
            } catch (e: HqException) {
                if (e.error != TurnError.HQ_UNREACHABLE || t.cancelled || ++attempt > RETRIES) throw e
                pause(RETRY_MILLIS * attempt)
            }
        }
    }

    private companion object {
        const val RETRIES = 2
        const val RETRY_MILLIS = 1_000L
    }
}
