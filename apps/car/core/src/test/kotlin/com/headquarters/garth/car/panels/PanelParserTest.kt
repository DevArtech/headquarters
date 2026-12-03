package com.headquarters.garth.car.panels

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class PanelParserTest {
    @Test
    fun `json reads what HQ sends, escapes and all`() {
        val v = Json.parse("""{"a":[1,2.5,-3e2,true,false,null],"s":"line\nnext \"q\" é \\ /","o":{}}""") as Map<*, *>
        assertEquals(listOf(1.0, 2.5, -300.0, true, false, null), v["a"])
        assertEquals("line\nnext \"q\" é \\ /", v["s"])
        assertEquals(emptyMap<String, Any?>(), v["o"])
        for (bad in listOf("{", "[1,]", "{\"a\" 1}", "\"open", "tru", "{} x", "[".repeat(100) + "]".repeat(100))) {
            assertThrows(bad, JsonException::class.java) { Json.parse(bad) }
        }
    }

    @Test
    fun `every block type parses, a message verbatim`() {
        val set = PanelParser.parseSet(
            """{"panels":[{"id":"ui_1","title":"All","createdAt":1,"updatedAt":2,"blocks":[
              {"type":"heading","text":"H"},
              {"type":"text","text":"**b** and `c`"},
              {"type":"callout","tone":"warn","title":"T","text":"x"},
              {"type":"stats","items":[{"label":"ETA","value":12,"hint":"min","tone":"good"}]},
              {"type":"kv","items":[{"key":"k","value":3.5}]},
              {"type":"list","items":["a",2,null],"ordered":true},
              {"type":"steps","items":[{"title":"one","status":"done"},{"title":"two","detail":"d"}]},
              {"type":"table","columns":["a","b"],"rows":[["x",1234567],[true,null]]},
              {"type":"chart","kind":"line","labels":["m","t"],"series":[{"name":"s","values":[1,null]}],"unit":"%"},
              {"type":"progress","label":"p","value":30,"max":60},
              {"type":"code","code":"  x = 1\n","language":"py"},
              {"type":"task","taskId":"t1","title":"Build","status":"running","outpost":"PC"},
              {"type":"actions","items":[{"label":"Send","say":"yes, send it"},{"label":"Empty","say":""}]},
              {"type":"html","html":"<b>hi</b>","height":120},
              {"type":"message","direction":"draft","who":"Ava","via":"Signal","text":"  two spaces\n\nand a gap  "},
              {"type":"image","source":"test-card","alt":"icon"},
              {"type":"hologram"}
            ]}]}""",
        )!!
        val b = set.single().blocks
        assertEquals(17, b.size)
        assertEquals(Block.Text("**b** and `c`"), b[1])
        assertEquals(Block.Callout(Tone.WARN, "T", "x"), b[2])
        assertEquals(Stat("ETA", "12", "min", Tone.GOOD), (b[3] as Block.Stats).items.single())
        assertEquals("3.5", (b[4] as Block.Kv).items.single().second)
        assertEquals(Block.Bullets(listOf("a", "2", "—"), true), b[5])
        assertEquals(StepStatus.PENDING, (b[6] as Block.Steps).items[1].status)
        assertEquals(listOf(listOf("x", "1.2M"), listOf("✓", "—")), (b[7] as Block.Table).rows)
        assertEquals(Block.Chart(false, null, listOf("m", "t"), listOf(Series("s", listOf(1.0, null))), "%"), b[8])
        assertEquals(Block.Progress("p", 30.0, 60.0, null), b[9])
        assertEquals(Block.Code("  x = 1\n", "py"), b[10])
        assertEquals(Block.TaskCard("t1", "Build", "running", "PC"), b[11])
        assertEquals(listOf(Action("Send", "yes, send it")), (b[12] as Block.Actions).items)
        assertEquals(Block.Html("<b>hi</b>", 120), b[13])
        assertEquals(Block.Message(Direction.DRAFT, "Ava", "Signal", null, "  two spaces\n\nand a gap  "), b[14])
        assertEquals(Block.Image("test-card", "icon"), b[15])
        assertEquals(Block.Unknown("hologram"), b[16])
    }

    @Test
    fun `a product parses with its details, a missing part as null`() {
        val b = PanelParser.parseSet(
            """{"panels":[{"id":"p","title":"t","blocks":[
              {"type":"product","source":"test-card","title":"Lamp","price":"$20","details":[{"key":"Colour","value":"Red"},{"key":"Watts","value":40}]},
              {"type":"product","source":"a","alt":"x","title":"B","subtitle":"s","note":"n"}
            ]}]}""",
        )!!.single().blocks
        assertEquals(Block.Product("test-card", null, "Lamp", null, "$20", listOf("Colour" to "Red", "Watts" to "40"), null), b[0])
        assertEquals(Block.Product("a", "x", "B", "s", null, emptyList(), "n"), b[1])
    }

    @Test
    fun `a frame that isn't a set changes nothing`() {
        assertNull(PanelParser.parseSet("not json"))
        assertNull(PanelParser.parseSet("""{"other":1}"""))
        assertEquals(emptyList<Panel>(), PanelParser.parseSet("""{"panels":[]}"""))
        assertTrue(PanelParser.parseSet("""{"panels":[{"title":"no id"}]}""")!!.isEmpty())
    }

    @Test
    fun `numbers read as the web shows them`() {
        assertEquals("12", PanelParser.number(12.0))
        assertEquals("3.14", PanelParser.number(3.14159))
        assertEquals("9999", PanelParser.number(9999.0))
        assertEquals("12.3K", PanelParser.number(12_345.0))
        assertEquals("-2.5M", PanelParser.number(-2_500_000.0))
        assertEquals("0", PanelParser.number(0.0))
    }
}
