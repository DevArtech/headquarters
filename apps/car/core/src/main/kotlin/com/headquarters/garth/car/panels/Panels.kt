package com.headquarters.garth.car.panels

import kotlin.math.abs
import kotlin.math.roundToLong

/** A panel's colour, as the web's tones. */
enum class Tone { NEUTRAL, INFO, GOOD, WARN, BAD }

/**
 * One of G.A.R.T.H.'s panels, as HQ's GET /api/car/panels sends it: the show_ui catalog of packages/protocol, every type.
 * A type this build doesn't know arrives as [Block.Unknown], so a newer HQ never blanks the panel.
 */
data class Panel(val id: String, val title: String, val blocks: List<Block>, val createdAt: Long, val updatedAt: Long)

sealed interface Block {
    data class Heading(val text: String) : Block
    data class Text(val text: String) : Block
    data class Callout(val tone: Tone, val title: String?, val text: String) : Block
    data class Stats(val items: List<Stat>) : Block
    data class Kv(val items: List<Pair<String, String>>) : Block
    data class Bullets(val items: List<String>, val ordered: Boolean) : Block
    data class Steps(val items: List<Step>) : Block
    data class Table(val columns: List<String>, val rows: List<List<String>>) : Block
    data class Chart(val bars: Boolean, val title: String?, val labels: List<String>, val series: List<Series>, val unit: String?) : Block
    data class Progress(val label: String, val value: Double, val max: Double, val tone: Tone?) : Block
    data class Code(val code: String, val language: String?) : Block
    data class TaskCard(val taskId: String, val title: String, val status: String, val outpost: String?) : Block
    data class Actions(val items: List<Action>) : Block
    data class Html(val html: String, val height: Int?) : Block
    data class Message(val direction: Direction, val who: String, val via: String?, val at: String?, val text: String) : Block
    data class Image(val source: String, val alt: String?) : Block

    /** A product card: its picture on the left, what it is on the right. [source] follows an image's rules. */
    data class Product(
        val source: String,
        val alt: String?,
        val title: String,
        val subtitle: String?,
        val price: String?,
        val details: List<Pair<String, String>>,
        val note: String?,
    ) : Block

    /**
     * Karaoke mode's lyrics (HQ's karaoke.ts): the song's lines, and where playback stood at [anchorMs], already turned
     * into the phone's clock (HQ's anchor time plus how far the phone's clock is ahead of HQ's, from the frame's sentAt).
     * Drawn by [LyricsView] at each frame, so the current line moves without HQ sending anything.
     */
    data class Lyrics(
        val title: String,
        val artist: String?,
        val lines: List<LyricLine>,
        val progressMs: Long,
        val anchorMs: Long,
        val playing: Boolean,
        val durationMs: Long,
        val synced: Boolean,
        val note: String?,
        /** The calmer view the operator can ask for: the current line only, no word moving ([LyricsView]). */
        val linesOnly: Boolean = false,
    ) : Block
    data class Unknown(val type: String) : Block
}

data class Stat(val label: String, val value: String, val hint: String?, val tone: Tone?)
data class Step(val title: String, val detail: String?, val status: StepStatus)
enum class StepStatus { DONE, ACTIVE, PENDING, FAILED }
data class Series(val name: String, val values: List<Double?>)
data class Action(val label: String, val say: String)
enum class Direction { DRAFT, INCOMING, SENT }

object PanelParser {
    /**
     * A frame of the stream: {"panels": [...], "sentAt": ms}. Null if it isn't one, so a bad frame leaves what's on screen
     * alone. [receivedAt] is the phone's clock as it arrived: with HQ's sentAt it turns HQ's times into the phone's, through
     * [sync] (the stream's, so a frame slow to arrive doesn't count its delay as clock offset), or this frame alone without.
     */
    fun parseSet(data: String, receivedAt: Long = System.currentTimeMillis(), sync: ClockSync? = null): List<Panel>? = try {
        val root = Json.parse(data) as? Map<*, *> ?: throw JsonException("not an object")
        val list = root["panels"] as? List<*> ?: throw JsonException("no panels")
        val ahead = (root["sentAt"] as? Double)?.let { sent -> sync?.ahead(receivedAt, sent.toLong()) ?: (receivedAt - sent.toLong()) } ?: 0L
        list.mapNotNull { p -> (p as? Map<*, *>)?.let { panel(it, ahead) } }
    } catch (_: JsonException) {
        null
    }

    private fun panel(o: Map<*, *>, ahead: Long): Panel? {
        val id = o["id"] as? String ?: return null
        val blocks = (o["blocks"] as? List<*>).orEmpty().mapNotNull { b -> (b as? Map<*, *>)?.let { block(it, ahead) } }
        return Panel(id, o.str("title"), blocks, (o["createdAt"] as? Double)?.toLong() ?: 0, (o["updatedAt"] as? Double)?.toLong() ?: 0)
    }

    private fun Map<*, *>.str(key: String): String = when (val v = this[key]) {
        is String -> v
        is Double -> number(v)
        is Boolean -> v.toString()
        else -> ""
    }

    private fun Map<*, *>.opt(key: String): String? = (this[key] as? String)?.takeIf { it.isNotEmpty() } ?: (this[key] as? Double)?.let(::number)
    private fun Map<*, *>.list(key: String): List<Map<*, *>> = (this[key] as? List<*>).orEmpty().filterIsInstance<Map<*, *>>()
    private fun Map<*, *>.strings(key: String): List<String> = (this[key] as? List<*>).orEmpty().map { cell(it) }
    private fun Map<*, *>.tone(key: String): Tone? = (this[key] as? String)?.let { t -> Tone.entries.firstOrNull { it.name.equals(t, ignoreCase = true) } }

    private fun block(o: Map<*, *>, ahead: Long): Block = when (val type = o["type"] as? String ?: "") {
        "heading" -> Block.Heading(o.str("text"))
        "text" -> Block.Text(o.str("text"))
        "callout" -> Block.Callout(o.tone("tone") ?: Tone.INFO, o.opt("title"), o.str("text"))
        "stats" -> Block.Stats(o.list("items").map { Stat(it.str("label"), it.str("value"), it.opt("hint"), it.tone("tone")) })
        "kv" -> Block.Kv(o.list("items").map { it.str("key") to it.str("value") })
        "list" -> Block.Bullets(o.strings("items"), o["ordered"] == true)
        "steps" -> Block.Steps(
            o.list("items").map { s ->
                Step(s.str("title"), s.opt("detail"), StepStatus.entries.firstOrNull { it.name.equals(s["status"] as? String, ignoreCase = true) } ?: StepStatus.PENDING)
            },
        )
        "table" -> Block.Table(o.strings("columns"), (o["rows"] as? List<*>).orEmpty().map { row -> (row as? List<*>).orEmpty().map(::cell) })
        "chart" -> Block.Chart(
            bars = o["kind"] != "line",
            title = o.opt("title"),
            labels = o.strings("labels"),
            series = o.list("series").map { s -> Series(s.str("name"), (s["values"] as? List<*>).orEmpty().map { (it as? Double)?.takeIf(Double::isFinite) }) },
            unit = o.opt("unit"),
        )
        "progress" -> Block.Progress(o.str("label"), o["value"] as? Double ?: 0.0, (o["max"] as? Double)?.takeIf { it > 0 } ?: 100.0, o.tone("tone"))
        "code" -> Block.Code(o.str("code"), o.opt("language"))
        "task" -> Block.TaskCard(o.str("taskId"), o.opt("title") ?: o.str("taskId"), o.opt("status") ?: "unknown", o.opt("outpost"))
        "actions" -> Block.Actions(o.list("items").map { Action(it.str("label"), it.str("say")) }.filter { it.say.isNotBlank() })
        "html" -> Block.Html(o.str("html"), (o["height"] as? Double)?.toInt())
        "message" -> Block.Message(
            Direction.entries.firstOrNull { it.name.equals(o["direction"] as? String, ignoreCase = true) } ?: Direction.INCOMING,
            o.str("who"),
            o.opt("via"),
            o.opt("at"),
            o.str("text"),
        )
        "image" -> Block.Image(o.str("source"), o.opt("alt"))
        "product" -> Block.Product(
            o.str("source"),
            o.opt("alt"),
            o.str("title"),
            o.opt("subtitle"),
            o.opt("price"),
            o.list("details").map { it.str("key") to it.str("value") },
            o.opt("note"),
        )
        "lyrics" -> {
            val anchor = o["anchor"] as? Map<*, *>
            Block.Lyrics(
                title = o.str("title"),
                artist = o.opt("artist"),
                lines = o.list("lines").map { l ->
                    LyricLine((l["t"] as? Double)?.toLong() ?: 0L, l.str("text"), (l["w"] as? List<*>).orEmpty().mapNotNull { (it as? Double)?.toLong() }, (l["e"] as? Double)?.toLong() ?: 0L)
                }.sortedBy { it.t },
                progressMs = (anchor?.get("progressMs") as? Double)?.toLong() ?: 0L,
                anchorMs = ((anchor?.get("atEpochMs") as? Double)?.toLong() ?: 0L) + ahead,
                playing = anchor?.get("playing") == true,
                durationMs = (o["durationMs"] as? Double)?.toLong() ?: 0L,
                synced = o["synced"] == true,
                note = o.opt("note"),
                linesOnly = o["linesOnly"] == true,
            )
        }
        else -> Block.Unknown(type)
    }

    /** A table cell or list item, as the web shows it: a dash for nothing, a tick or a cross for a boolean. */
    fun cell(v: Any?): String = when (v) {
        null -> "—"
        is Boolean -> if (v) "✓" else "✗"
        is Double -> number(v)
        is String -> v
        else -> v.toString()
    }

    /** As the web's fmtNum: whole numbers without a point, two places at most, and large ones compact. */
    fun number(n: Double): String {
        if (!n.isFinite()) return n.toString()
        if (abs(n) >= 10_000) {
            val (div, suffix) = when {
                abs(n) >= 1e12 -> 1e12 to "T"
                abs(n) >= 1e9 -> 1e9 to "B"
                abs(n) >= 1e6 -> 1e6 to "M"
                else -> 1e3 to "K"
            }
            return trim((n / div * 10).roundToLong() / 10.0) + suffix
        }
        return trim((n * 100).roundToLong() / 100.0)
    }

    private fun trim(d: Double): String {
        val s = if (d == d.toLong().toDouble()) d.toLong().toString() else d.toString()
        return if (s.contains('E')) java.math.BigDecimal(d).stripTrailingZeros().toPlainString() else s
    }
}
