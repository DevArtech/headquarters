package com.headquarters.garth.car.panels

/**
 * Just enough JSON for the panel stream, so core stays plain Kotlin with no library. Objects become maps, arrays lists,
 * numbers doubles; anything malformed throws [JsonException]. Nesting is bounded, so a hostile frame can't overflow the stack.
 */
class JsonException(message: String) : Exception(message)

object Json {
    private const val MAX_DEPTH = 64

    fun parse(text: String): Any? {
        val r = Reader(text)
        val value = r.value(0)
        r.space()
        if (!r.done()) throw JsonException("trailing characters at ${r.at}")
        return value
    }

    private class Reader(val s: String) {
        var at = 0

        fun done() = at >= s.length

        fun space() {
            while (at < s.length && s[at].isWhitespace()) at++
        }

        fun value(depth: Int): Any? {
            if (depth > MAX_DEPTH) throw JsonException("nested too deeply")
            space()
            if (done()) throw JsonException("unexpected end")
            return when (val c = s[at]) {
                '{' -> obj(depth)
                '[' -> arr(depth)
                '"' -> str()
                't' -> word("true", true)
                'f' -> word("false", false)
                'n' -> word("null", null)
                else -> if (c == '-' || c.isDigit()) num() else throw JsonException("unexpected '$c' at $at")
            }
        }

        private fun word(w: String, v: Any?): Any? {
            if (!s.startsWith(w, at)) throw JsonException("bad literal at $at")
            at += w.length
            return v
        }

        private fun num(): Double {
            val start = at
            if (s[at] == '-') at++
            while (at < s.length && (s[at].isDigit() || s[at] in ".eE+-")) at++
            return s.substring(start, at).toDoubleOrNull() ?: throw JsonException("bad number at $start")
        }

        private fun str(): String {
            at++ // the opening quote
            val out = StringBuilder()
            while (true) {
                if (done()) throw JsonException("unterminated string")
                val c = s[at++]
                when (c) {
                    '"' -> return out.toString()
                    '\\' -> {
                        if (done()) throw JsonException("unterminated escape")
                        when (val e = s[at++]) {
                            '"' -> out.append('"')
                            '\\' -> out.append('\\')
                            '/' -> out.append('/')
                            'b' -> out.append('\b')
                            'f' -> out.append('\u000C')
                            'n' -> out.append('\n')
                            'r' -> out.append('\r')
                            't' -> out.append('\t')
                            'u' -> {
                                if (at + 4 > s.length) throw JsonException("bad unicode escape")
                                out.append(s.substring(at, at + 4).toIntOrNull(16)?.toChar() ?: throw JsonException("bad unicode escape"))
                                at += 4
                            }
                            else -> throw JsonException("bad escape \\$e")
                        }
                    }
                    else -> out.append(c)
                }
            }
        }

        private fun obj(depth: Int): Map<String, Any?> {
            at++
            val out = LinkedHashMap<String, Any?>()
            space()
            if (!done() && s[at] == '}') {
                at++
                return out
            }
            while (true) {
                space()
                if (done() || s[at] != '"') throw JsonException("expected a key at $at")
                val key = str()
                space()
                if (done() || s[at] != ':') throw JsonException("expected ':' at $at")
                at++
                out[key] = value(depth + 1)
                space()
                if (done()) throw JsonException("unterminated object")
                when (s[at++]) {
                    ',' -> continue
                    '}' -> return out
                    else -> throw JsonException("expected ',' or '}' at ${at - 1}")
                }
            }
        }

        private fun arr(depth: Int): List<Any?> {
            at++
            val out = ArrayList<Any?>()
            space()
            if (!done() && s[at] == ']') {
                at++
                return out
            }
            while (true) {
                out += value(depth + 1)
                space()
                if (done()) throw JsonException("unterminated array")
                when (s[at++]) {
                    ',' -> continue
                    ']' -> return out
                    else -> throw JsonException("expected ',' or ']' at ${at - 1}")
                }
            }
        }
    }
}
