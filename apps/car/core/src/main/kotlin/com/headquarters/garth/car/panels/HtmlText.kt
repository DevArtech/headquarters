package com.headquarters.garth.car.panels

/**
 * An html block's words, for when it can't be rendered on the phone: scripts and styles dropped, tags gone, block
 * elements and <br> as line breaks, the common entities decoded, and the first [maxLines] lines that hold anything.
 */
object HtmlText {
    private val dropped = Regex("""<(script|style|head|template)\b[^>]*>.*?</\1\s*>""", setOf(RegexOption.IGNORE_CASE, RegexOption.DOT_MATCHES_ALL))
    private val comment = Regex("""<!--.*?-->""", RegexOption.DOT_MATCHES_ALL)
    private val breaks = Regex("""<(br|/p|/div|/li|/h[1-6]|/tr|/table|/pre|/section|/article|hr)\b[^>]*>""", RegexOption.IGNORE_CASE)
    private val items = Regex("""<li\b[^>]*>""", RegexOption.IGNORE_CASE)
    private val cells = Regex("""</t[dh]\s*>""", RegexOption.IGNORE_CASE)
    private val tags = Regex("""<[^>]*>""")
    private val numeric = Regex("""&#(x?)([0-9a-fA-F]+);""")
    private val named = mapOf("&nbsp;" to " ", "&lt;" to "<", "&gt;" to ">", "&quot;" to "\"", "&#39;" to "'", "&apos;" to "'", "&mdash;" to "—", "&ndash;" to "–", "&hellip;" to "…", "&amp;" to "&")

    fun firstLines(html: String, maxLines: Int = 12): List<String> {
        var s = comment.replace(html, "")
        s = dropped.replace(s, "")
        s = items.replace(s, "\n• ")
        s = cells.replace(s, "  ")
        s = breaks.replace(s, "\n")
        s = tags.replace(s, "")
        s = numeric.replace(s) { m ->
            val code = m.groupValues[2].toIntOrNull(if (m.groupValues[1].isEmpty()) 10 else 16)
            if (code != null && code in 1..0x10FFFF) String(Character.toChars(code)) else ""
        }
        for ((k, v) in named) s = s.replace(k, v)
        return s.lines().map { it.replace(Regex("[ \t ]+"), " ").trim() }.filter { it.isNotEmpty() }.take(maxLines)
    }
}
