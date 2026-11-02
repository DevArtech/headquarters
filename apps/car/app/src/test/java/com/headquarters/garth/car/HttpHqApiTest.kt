package com.headquarters.garth.car

import com.headquarters.garth.car.hq.HttpHqApi
import com.headquarters.garth.car.voice.HqException
import com.headquarters.garth.car.voice.ReplyFrame
import com.headquarters.garth.car.voice.TurnError
import java.io.DataInputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList
import kotlin.concurrent.thread
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

/** The real HTTP client against a small local server. HqAddress, tested in core, is what keeps real use to HTTPS. */
@RunWith(RobolectricTestRunner::class)
class HttpHqApiTest {
    private class Answer(val status: Int, val body: ByteArray, val headers: Map<String, String>)
    private class Seen(val path: String, val authorization: String?, val contentType: String?, val body: ByteArray)

    private val credential = "test-credential-not-a-real-one"
    private val answers = ConcurrentHashMap<String, Answer>()
    private val seen = CopyOnWriteArrayList<Seen>()
    private lateinit var server: ServerSocket
    private lateinit var base: String

    @Before
    fun start() {
        server = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"))
        base = "http://127.0.0.1:${server.localPort}"
        val listening = server
        thread(isDaemon = true) {
            while (!listening.isClosed) {
                val socket = try {
                    listening.accept()
                } catch (_: java.io.IOException) {
                    return@thread
                }
                socket.use { s ->
                    val input = DataInputStream(s.getInputStream())
                    val request = input.readRequestLine()
                    val headers = mutableMapOf<String, String>()
                    while (true) {
                        val line = input.readRequestLine()
                        if (line.isEmpty()) break
                        headers[line.substringBefore(":").trim().lowercase()] = line.substringAfter(":").trim()
                    }
                    val body = ByteArray(headers["content-length"]?.toInt() ?: 0).also { input.readFully(it) }
                    val path = request.split(" ")[1].substringBefore("?")
                    seen += Seen(path, headers["authorization"], headers["content-type"], body)
                    val answer = answers[path] ?: Answer(404, ByteArray(0), emptyMap())
                    val head = buildString {
                        append("HTTP/1.1 ${answer.status} X\r\nConnection: close\r\nContent-Length: ${answer.body.size}\r\n")
                        answer.headers.forEach { (k, v) -> append("$k: $v\r\n") }
                        append("\r\n")
                    }
                    s.getOutputStream().apply {
                        write(head.toByteArray())
                        write(answer.body)
                        flush()
                    }
                }
            }
        }
    }

    private fun DataInputStream.readRequestLine(): String {
        val line = StringBuilder()
        while (true) {
            val c = read()
            if (c < 0 || c == '\n'.code) return line.toString().trimEnd('\r')
            line.append(c.toChar())
        }
    }

    @After
    fun stop() {
        server.close()
    }

    private fun route(path: String, status: Int = 200, body: ByteArray = ByteArray(0), headers: Map<String, String> = emptyMap()) {
        answers[path] = Answer(status, body, headers)
    }

    private val api get() = HttpHqApi(base, credential)

    private fun errorOf(block: () -> Unit): TurnError {
        try {
            block()
        } catch (e: HqException) {
            return e.error
        }
        fail("it should have failed")
        throw AssertionError()
    }

    @Test
    fun `speech goes to stt as raw bytes, with the credential, and text comes back`() {
        route("/api/stt", body = """{"text":"hello there"}""".toByteArray())
        val pcm = byteArrayOf(1, 2, 3, 4, 5, 6, 7, 8)
        assertEquals("hello there", api.transcribe(pcm))
        assertArrayEquals(pcm, seen.single().body)
        assertEquals("application/octet-stream", seen.single().contentType)
        assertEquals("Bearer $credential", seen.single().authorization)
    }

    @Test
    fun `a message carries its id and whether the last reply was cut off, and no channel`() {
        route("/api/garth", body = """{"ok":true}""".toByteArray())
        api.say("send it", "message-id-1", true)
        val sent = JSONObject(String(seen.single().body))
        assertEquals("send it", sent.getString("text"))
        assertEquals("message-id-1", sent.getString("messageId"))
        assertTrue(sent.getBoolean("cutOff"))
        assertFalse(sent.has("channelId"))
        assertFalse(sent.has("clientId"))
    }

    @Test
    fun `the voice comes back as bytes`() {
        val wav = byteArrayOf(9, 8, 7)
        route("/api/tts", body = wav)
        assertArrayEquals(wav, api.speech("Hello."))
    }

    @Test
    fun `the stream gives frames in order, keep-alives as null, and stops when asked`() {
        val stream = """: beat

id: 1
data: {"seq":1,"state":"thinking"}

id: 2
data: {"seq":2,"state":"speaking","say":"Hello there."}

data: not json, and skipped

id: 3
data: {"seq":3,"state":"idle","done":true,"spoke":true}

id: 4
data: {"seq":4,"state":"idle"}

"""
        route("/api/car/replies", body = stream.toByteArray(), headers = mapOf("Content-Type" to "text/event-stream"))
        val got = mutableListOf<ReplyFrame?>()
        api.replies("message-id-1", 0) { frame ->
            got += frame
            frame?.done != true
        }
        assertEquals(
            listOf(null, ReplyFrame(1, "thinking"), ReplyFrame(2, "speaking", say = "Hello there."), ReplyFrame(3, "idle", done = true, spoke = true)),
            got,
        )
        assertEquals("Bearer $credential", seen.single().authorization)
    }

    @Test
    fun `each failure becomes what the operator should hear`() {
        route("/api/stt", status = 401)
        route("/api/tts", status = 503, body = """{"error":"neural voice disabled"}""".toByteArray())
        route("/api/garth", status = 502)
        route("/api/car/replies", status = 404)
        assertEquals(TurnError.NOT_PAIRED, errorOf { api.transcribe(ByteArray(4)) })
        assertEquals(TurnError.HQ_FAILED, errorOf { api.speech("x") })
        assertEquals(TurnError.HQ_UNREACHABLE, errorOf { api.say("x", "message-id-1", false) })
        assertEquals(TurnError.ANSWER_LOST, errorOf { api.replies("gone", 0) { true } })
    }

    @Test
    fun `nothing listening is unreachable`() {
        server.close()
        assertEquals(TurnError.HQ_UNREACHABLE, errorOf { api.transcribe(ByteArray(4)) })
    }

    @Test
    fun `a redirect is refused, so the credential doesn't follow it elsewhere`() {
        route("/elsewhere", body = """{"text":"followed"}""".toByteArray())
        route("/api/stt", status = 302, headers = mapOf("Location" to "$base/elsewhere"))
        assertEquals(TurnError.HQ_FAILED, errorOf { api.transcribe(ByteArray(4)) })
        assertFalse(seen.any { it.path == "/elsewhere" })
    }

    @Test
    fun `aborted, it makes no more calls`() {
        route("/api/stt", body = """{"text":"x"}""".toByteArray())
        val a = api
        a.abort()
        errorOf { a.transcribe(ByteArray(4)) }
        assertEquals(0, seen.size)
    }

    @Test
    fun `pairing spends the code and returns what HQ says, and a refusal is null`() {
        route("/car/pair", body = """{"credential":"new-one","url":"https://mac.example-tailnet.ts.net"}""".toByteArray())
        val paired = HttpHqApi.redeem(base, "ABCDEFGH23")!!
        assertEquals("new-one", paired.credential)
        assertEquals("ABCDEFGH23", JSONObject(String(seen.single().body)).getString("code"))
        assertEquals("no credential exists to send yet", null, seen.single().authorization)

        route("/car/pair", status = 404, body = """{"error":"no"}""".toByteArray())
        assertEquals(null, HttpHqApi.redeem(base, "ABCDEFGH23"))
    }
}
