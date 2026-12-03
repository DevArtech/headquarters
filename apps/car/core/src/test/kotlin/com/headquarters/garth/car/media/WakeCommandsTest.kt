package com.headquarters.garth.car.media

import com.headquarters.garth.car.panels.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** The pure parts of waking the Jellyfin app and starting a playlist from its browse tree (MediaAppWaker does the Android part). */
class WakeCommandParseTest {
    @Test
    fun wakeNeedsAPackage() {
        assertEquals(MediaCommand.WakeApp("w1", "org.jellyfin.mobile"), MediaCommand.parse("""{"id":"w1","cmd":"wakeMediaApp","package":"org.jellyfin.mobile"}"""))
        assertNull(MediaCommand.parse("""{"id":"w2","cmd":"wakeMediaApp"}"""))
        assertNull(MediaCommand.parse("""{"id":"w3","cmd":"wakeMediaApp","package":""}"""))
        assertNull(MediaCommand.parse("""{"id":"w4","cmd":"wakeMediaApp","package":7}"""))
    }

    @Test
    fun startFromBrowseTakesAPlaylistAndOptionalSongShuffleAndOrFirst() {
        assertEquals(
            MediaCommand.StartFromBrowse("s1", "org.jellyfin.mobile", "Car Songs", null, false, false),
            MediaCommand.parse("""{"id":"s1","cmd":"startFromBrowse","package":"org.jellyfin.mobile","playlist":"Car Songs"}"""),
        )
        assertEquals(
            MediaCommand.StartFromBrowse("s2", "org.jellyfin.mobile", "Car Songs", "Immortals", true, true),
            MediaCommand.parse("""{"id":"s2","cmd":"startFromBrowse","package":"org.jellyfin.mobile","playlist":" Car Songs ","song":"Immortals","shuffle":true,"orFirst":true}"""),
        )
    }

    @Test
    fun aMalformedStartIsDroppedNotGuessedAt() {
        val base = """"id":"s","cmd":"startFromBrowse","package":"org.jellyfin.mobile""""
        assertNull(MediaCommand.parse("{$base}"))
        assertNull(MediaCommand.parse("""{$base,"playlist":""}"""))
        assertNull(MediaCommand.parse("""{$base,"playlist":"Car Songs","song":5}"""))
        assertNull(MediaCommand.parse("""{$base,"playlist":"Car Songs","shuffle":"yes"}"""))
        assertNull(MediaCommand.parse("""{"id":"s","cmd":"startFromBrowse","playlist":"Car Songs"}"""))
        assertNull(MediaCommand.parse("""{$base,"playlist":"${"x".repeat(201)}"}"""))
    }

    @Test
    fun theCommanderNeverRunsAWakeOnTheReportedSession() {
        val r = MediaCommander.execute(MediaCommand.WakeApp("w", "org.jellyfin.mobile"), null, null)
        assertEquals("refused", r.result)
    }
}

class WakePolicyTest {
    @Test
    fun onlyTheJellyfinAppMayBeWoken() {
        assertTrue(WakePolicy.permits("org.jellyfin.mobile"))
        for (p in listOf("com.spotify.music", "com.google.android.apps.youtube.music", "org.jellyfin.mobile.evil", "", "com.android.settings")) {
            assertEquals(p, "refused", WakePolicy.refusal(p, inCall = false)?.result)
        }
        assertNull(WakePolicy.refusal("org.jellyfin.mobile", inCall = false))
    }

    @Test
    fun neverDuringACall() {
        val r = WakePolicy.refusal("org.jellyfin.mobile", inCall = true)
        assertEquals("refused", r?.result)
        assertTrue(r?.note!!.contains("call"))
    }
}

class BrowsePickTest {
    private fun node(title: String, browsable: Boolean = false, playable: Boolean = !browsable) = BrowseNode("id:$title", title, browsable, playable)

    private val views = listOf(node("Music", browsable = true), node("Playlists", browsable = true))
    private val playlists = listOf(node("Car Songs", browsable = true), node("Car Songs (old)", browsable = true), node("Gym", browsable = true))
    private val songs = listOf(node("Dog Days Are Over"), node("Dracula"), node("Immortals"), node("Stand by Me"))

    @Test
    fun thePlaylistIsFoundByItsTitleIgnoringCaseAndPunctuation() {
        assertNull(BrowsePick.playlist(views, "Car Songs"))
        assertEquals("Car Songs", BrowsePick.playlist(playlists, "car songs")?.title)
        assertEquals("Car Songs", BrowsePick.playlist(playlists, "Car-Songs!")?.title)
        assertEquals("a unique prefix", "Gym", BrowsePick.playlist(playlists, "gy")?.title)
        assertNull("two start with it: no guess", BrowsePick.playlist(playlists, "car"))
        assertNull("only browsable nodes are playlists", BrowsePick.playlist(listOf(node("Car Songs", browsable = false)), "Car Songs"))
    }

    @Test
    fun theSongAskedForWithOrWithoutItsArtist() {
        assertEquals("Immortals", BrowsePick.song(songs, "Immortals by Fall Out Boy", false, false) { 0.0 }?.title)
        assertEquals("Stand by Me", BrowsePick.song(songs, "stand by me", false, false) { 0.0 }?.title)
        assertNull("not there and no fallback", BrowsePick.song(songs, "Take On Me", false, false) { 0.0 })
        assertEquals("orFirst: the first", "Dog Days Are Over", BrowsePick.song(songs, "Take On Me", false, true) { 0.0 }?.title)
    }

    @Test
    fun shuffleStartsARandomSongAndNoSongStartsTheFirst() {
        assertEquals("Stand by Me", BrowsePick.song(songs, null, true, false) { 0.99 }?.title)
        assertEquals("Dracula", BrowsePick.song(songs, null, true, false) { 0.3 }?.title)
        assertEquals("Dog Days Are Over", BrowsePick.song(songs, null, false, false) { 0.99 }?.title)
        assertNull(BrowsePick.song(listOf(node("Folder", browsable = true)), null, false, true) { 0.0 })
    }
}

class ReportFeaturesTest {
    @Test
    fun everyReportSaysTheAppCanWakeAndStart() {
        val none = Json.parse(MediaReport.toJson(null, true, 0, 0, null, true)) as Map<*, *>
        assertEquals(listOf("wakeMediaApp", "startFromBrowse"), none["features"])
        val noAccess = Json.parse(MediaReport.toJson(null, false, 0, 0, null, true)) as Map<*, *>
        assertEquals(listOf("wakeMediaApp", "startFromBrowse"), noAccess["features"])
    }
}
