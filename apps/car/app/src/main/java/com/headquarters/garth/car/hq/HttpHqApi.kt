package com.headquarters.garth.car.hq

import com.headquarters.garth.car.voice.AnnouncementFrame
import com.headquarters.garth.car.voice.AnnouncementOutcome
import com.headquarters.garth.car.voice.CarLinkApi
import com.headquarters.garth.car.voice.HqApi
import com.headquarters.garth.car.voice.HqException
import com.headquarters.garth.car.voice.ReplyFrame
import com.headquarters.garth.car.voice.TurnError
import java.io.BufferedReader
import java.io.IOException
import java.net.HttpRetryException
import java.net.HttpURLConnection
import java.net.URL
import java.util.Collections
import org.json.JSONObject

/**
 * Headquarters over HTTPS, with the car credential. Redirects are never followed, since that would carry the credential
 * somewhere else, and nothing here logs a header, a body or a transcript.
 */
class HttpHqApi(private val base: String, private val credential: String) : HqApi, CarLinkApi, com.headquarters.garth.car.media.MediaLinkApi {
    private val open = Collections.synchronizedSet(mutableSetOf<HttpURLConnection>())

    @Volatile private var aborted = false

    override fun transcribe(float32: ByteArray): String {
        val reply = call("/api/stt", "application/octet-stream", float32, readMillis = 60_000)
        return JSONObject(String(reply)).optString("text", "")
    }

    override fun say(text: String, messageId: String, cutOff: Boolean) {
        val body = JSONObject().put("text", text).put("messageId", messageId).put("cutOff", cutOff).toString()
        call("/api/garth", "application/json", body.toByteArray(), readMillis = 20_000)
    }

    override fun sayTapped(text: String, messageId: String, cutOff: Boolean) {
        val body = JSONObject().put("text", text).put("messageId", messageId).put("cutOff", cutOff).put("tapped", true).toString()
        call("/api/garth", "application/json", body.toByteArray(), readMillis = 20_000)
    }

    override fun panels(onEvent: (String?) -> Boolean) = readStream("/api/car/panels", { it }, onEvent)

    /** An image a panel shows, by GET: at most [MAX_IMAGE_BYTES], as HQ allows no more. */
    override fun image(ref: String): ByteArray {
        val c = connect("/api/car/image?ref=${java.net.URLEncoder.encode(ref, "UTF-8")}", readMillis = 30_000)
        try {
            check(c)
            if (c.contentLengthLong > MAX_IMAGE_BYTES) throw HqException(TurnError.HQ_FAILED, "image too large")
            return c.inputStream.use { input ->
                val out = java.io.ByteArrayOutputStream()
                val buffer = ByteArray(64 * 1024)
                while (true) {
                    val n = input.read(buffer)
                    if (n < 0) break
                    out.write(buffer, 0, n)
                    if (out.size() > MAX_IMAGE_BYTES) throw HqException(TurnError.HQ_FAILED, "image too large")
                }
                out.toByteArray()
            }
        } catch (e: IOException) {
            throw HqException(TurnError.HQ_UNREACHABLE)
        } finally {
            close(c)
        }
    }

    override fun speech(text: String): ByteArray {
        val body = JSONObject().put("text", text).toString()
        return call("/api/tts", "application/json", body.toByteArray(), readMillis = 60_000)
    }

    override fun replies(messageId: String, since: Int, onEvent: (ReplyFrame?) -> Boolean) =
        readStream("/api/car/replies?turn=${java.net.URLEncoder.encode(messageId, "UTF-8")}&since=$since", ::parse, onEvent)

    override fun announcements(since: Long, onEvent: (AnnouncementFrame?) -> Boolean) =
        readStream("/api/car/announcements?since=$since", ::parseAnnouncement, onEvent)

    override fun acknowledge(id: Long, outcome: AnnouncementOutcome) {
        val body = JSONObject().put("id", id).put("outcome", outcome.wire).toString()
        call("/api/car/announcements/ack", "application/json", body.toByteArray(), readMillis = 20_000)
    }

    override fun alive() {
        call("/api/car/announcements/alive", "application/json", "{}".toByteArray(), readMillis = 20_000)
    }

    override fun presence(inCar: Boolean) {
        call("/api/car/presence", "application/json", JSONObject().put("inCar", inCar).toString().toByteArray(), readMillis = 20_000)
    }

    override fun connected(event: com.headquarters.garth.car.voice.CarConnected): com.headquarters.garth.car.voice.CarConnectedReply {
        val reply = call("/api/car/connected", "application/json", event.toJson().toByteArray(), readMillis = 20_000)
        return try {
            com.headquarters.garth.car.voice.CarConnectedReply(JSONObject(String(reply)).optBoolean("wake", false))
        } catch (_: org.json.JSONException) {
            com.headquarters.garth.car.voice.CarConnectedReply(false)
        }
    }

    override fun mediaReport(json: String): Boolean {
        val reply = call("/api/car/media", "application/json", json.toByteArray(), readMillis = 20_000)
        return try {
            JSONObject(String(reply)).optBoolean("needQueue", false)
        } catch (_: org.json.JSONException) {
            false
        }
    }

    override fun mediaCommands(onEvent: (String?) -> Boolean) = readStream("/api/car/media/commands", { it }, onEvent)

    override fun mediaAck(json: String) {
        call("/api/car/media/ack", "application/json", json.toByteArray(), readMillis = 20_000)
    }

    override fun trace(lines: List<String>) {
        val body = JSONObject().put("lines", org.json.JSONArray(lines)).toString()
        call("/api/car/trace", "application/json", body.toByteArray(), readMillis = 20_000)
    }

    /** Server-sent events: each data line parsed, a null for each keep-alive, until the stream ends or [onEvent] says stop. */
    private fun <T : Any> readStream(path: String, parser: (String) -> T?, onEvent: (T?) -> Boolean) {
        val c = connect(path, readMillis = STREAM_SILENCE_MILLIS)
        try {
            check(c)
            BufferedReader(c.inputStream.reader(Charsets.UTF_8)).use { lines ->
                while (true) {
                    val line = lines.readLine() ?: return // the stream ended; the caller decides whether that was the end
                    val event = when {
                        line.startsWith("data: ") -> parser(line.substring(6)) ?: continue
                        line.startsWith(":") -> null
                        else -> continue
                    }
                    if (!onEvent(event)) return
                }
            }
        } catch (e: IOException) {
            throw HqException(TurnError.HQ_UNREACHABLE)
        } finally {
            close(c)
        }
    }

    private fun parseAnnouncement(data: String): AnnouncementFrame? = try {
        val o = JSONObject(data)
        AnnouncementFrame(id = o.getLong("id"), text = o.getString("text"), ttlMillis = o.getLong("ttlMs"))
    } catch (_: org.json.JSONException) {
        null
    }

    override fun abort() {
        aborted = true
        synchronized(open) { open.toList() }.forEach { it.disconnect() }
    }

    private fun parse(data: String): ReplyFrame? = try {
        val o = JSONObject(data)
        ReplyFrame(
            seq = o.getInt("seq"),
            state = o.getString("state"),
            say = if (o.has("say")) o.getString("say") else null,
            done = o.optBoolean("done", false),
            spoke = o.optBoolean("spoke", false),
            quiet = o.optBoolean("quiet", false),
        )
    } catch (_: org.json.JSONException) {
        null
    }

    private fun call(path: String, contentType: String, body: ByteArray, readMillis: Int): ByteArray {
        val c = connect(path, readMillis)
        try {
            c.requestMethod = "POST"
            c.doOutput = true
            c.setRequestProperty("Content-Type", contentType)
            c.setFixedLengthStreamingMode(body.size)
            c.outputStream.use { it.write(body) }
            check(c)
            return c.inputStream.use { it.readBytes() }
        } catch (e: HttpRetryException) {
            // how HttpURLConnection reports a refusal of a body it streamed and so can't send again
            throw HqException(if (e.responseCode() == 401) TurnError.NOT_PAIRED else TurnError.HQ_FAILED)
        } catch (e: IOException) {
            throw HqException(TurnError.HQ_UNREACHABLE)
        } finally {
            close(c)
        }
    }

    private fun connect(path: String, readMillis: Int): HttpURLConnection {
        if (aborted) throw HqException(TurnError.GENERIC, "aborted")
        return try {
            (URL(base + path).openConnection() as HttpURLConnection).apply {
                connectTimeout = CONNECT_MILLIS
                readTimeout = readMillis
                instanceFollowRedirects = false
                useCaches = false
                setRequestProperty("Authorization", "Bearer $credential")
                open += this
            }
        } catch (e: IOException) {
            throw HqException(TurnError.HQ_UNREACHABLE)
        }
    }

    private fun close(c: HttpURLConnection) {
        open -= c
        c.disconnect()
    }

    private fun check(c: HttpURLConnection) {
        when (val status = c.responseCode) {
            in 200..299 -> Unit
            401, 403 -> throw HqException(TurnError.NOT_PAIRED)
            // the stream's way of saying the turn is gone, as after a restart
            404 -> throw HqException(if (c.url.path == "/api/car/replies") TurnError.ANSWER_LOST else TurnError.HQ_FAILED)
            // a tunnel or proxy in front of HQ that's up without it
            502, 504 -> throw HqException(TurnError.HQ_UNREACHABLE)
            else -> throw HqException(TurnError.HQ_FAILED, "HTTP $status")
        }
    }

    /** Pairing: spend the code. No credential exists yet, so this stands alone. */
    companion object {
        private const val CONNECT_MILLIS = 8_000
        private const val STREAM_SILENCE_MILLIS = 40_000 // HQ sends a keep-alive every 15 s
        private const val MAX_IMAGE_BYTES = 20L * 1024 * 1024

        class Paired(val credential: String, val url: String)

        /** Blocks. Null if the code wasn't accepted; [IOException] if Headquarters couldn't be reached. */
        fun redeem(url: String, code: String): Paired? {
            val c = URL("$url/car/pair").openConnection() as HttpURLConnection
            try {
                c.connectTimeout = CONNECT_MILLIS
                c.readTimeout = 20_000
                c.instanceFollowRedirects = false
                c.useCaches = false
                c.requestMethod = "POST"
                c.doOutput = true
                c.setRequestProperty("Content-Type", "application/json")
                c.outputStream.use { it.write(JSONObject().put("code", code).toString().toByteArray()) }
                if (c.responseCode !in 200..299) return null
                val o = JSONObject(c.inputStream.use { String(it.readBytes()) })
                return Paired(o.getString("credential"), o.getString("url"))
            } finally {
                c.disconnect()
            }
        }
    }
}
