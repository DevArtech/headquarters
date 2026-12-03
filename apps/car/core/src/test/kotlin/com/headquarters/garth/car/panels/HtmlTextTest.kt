package com.headquarters.garth.car.panels

import org.junit.Assert.assertEquals
import org.junit.Test

class HtmlTextTest {
    @Test
    fun `an html block's words, without its scripts, styles or tags`() {
        val html = """<style>p{color:red}</style><h1>Plan</h1><p>Drive &amp; park&nbsp;&mdash; then <b>walk</b>.</p>
            <script>alert("x")</script><ul><li>one</li><li>two</li></ul><!-- hidden --><table><tr><td>a</td><td>b</td></tr></table>&#169;&#x263A;"""
        assertEquals(listOf("Plan", "Drive & park — then walk.", "• one", "• two", "a b", "©☺"), HtmlText.firstLines(html))
    }

    @Test
    fun `only the first lines`() {
        assertEquals(3, HtmlText.firstLines((1..20).joinToString("") { "<p>$it</p>" }, maxLines = 3).size)
        assertEquals(emptyList<String>(), HtmlText.firstLines("<svg><circle r='4'/></svg>"))
    }
}
