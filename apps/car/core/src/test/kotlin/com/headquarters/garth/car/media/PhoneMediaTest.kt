package com.headquarters.garth.car.media

import com.headquarters.garth.car.panels.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

private fun session(
    pkg: String = "org.jellyfin.mobile",
    title: String? = "Dracula",
    state: Int = PlaybackStates.PLAYING,
    position: Long = 10_000,
    updated: Long = 1_000,
    now: Long = 1_000,
    speed: Float = 1f,
    duration: Long? = 200_000,
    queue: List<QueueEntry> = emptyList(),
    active: Long? = null,
    actions: Long = 0,
) = SessionInfo(pkg, "Jellyfin", title, "Tame Impala", "Currents", duration, state, position, speed, updated, actions, queue, active, now)

class PlaybackMappingTest {
    @Test
    fun statesMapToTheFourHqKnows() {
        assertEquals(Playback.PLAYING, PlaybackStates.map(PlaybackStates.PLAYING))
        assertEquals(Playback.PLAYING, PlaybackStates.map(PlaybackStates.FAST_FORWARDING))
        assertEquals(Playback.PAUSED, PlaybackStates.map(PlaybackStates.PAUSED))
        assertEquals(Playback.BUFFERING, PlaybackStates.map(PlaybackStates.BUFFERING))
        assertEquals(Playback.BUFFERING, PlaybackStates.map(PlaybackStates.SKIPPING_TO_NEXT))
        assertEquals(Playback.STOPPED, PlaybackStates.map(PlaybackStates.ERROR))
        assertEquals(Playback.STOPPED, PlaybackStates.map(PlaybackStates.NONE))
    }

    @Test
    fun actionBitsBecomeNames() {
        val bits = 4L or 2L or 32L or 16L or 256L or 4096L
        assertEquals(listOf("play", "pause", "next", "previous", "seek", "skipToQueueItem"), MediaActions.names(bits))
        assertEquals(listOf("play", "setShuffle"), MediaActions.names(4L or (1L shl 21)))
    }
}

class AnchorTest {
    @Test
    fun aPlayingPositionMovesOnByTheElapsedTimeAtTheSpeed() {
        val s = session(position = 10_000, updated = 1_000, now = 4_000)
        assertEquals(13_000L, s.positionNowMs())
        assertEquals(16_000L, session(position = 10_000, updated = 1_000, now = 4_000, speed = 2f).positionNowMs())
    }

    @Test
    fun aPausedPositionStaysPut() {
        assertEquals(10_000L, session(state = PlaybackStates.PAUSED, now = 9_000).positionNowMs())
    }

    @Test
    fun positionNeverPassesTheEndOrGoesBelowZero() {
        assertEquals(200_000L, session(position = 199_000, updated = 1_000, now = 9_000).positionNowMs())
        assertEquals(0L, session(position = 0, updated = 1_000, now = 1_000).positionNowMs())
    }

    @Test
    fun anUnknownPositionIsNull() {
        assertNull(session(position = -1).positionNowMs())
    }

    @Test
    fun anUnknownUpdateTimeIsTakenAsTheLastPosition() {
        assertEquals(10_000L, session(position = 10_000, updated = 0, now = 50_000).positionNowMs())
    }

    @Test
    fun theReportCarriesPositionAgeAndAnEpochAnchor() {
        // read at elapsed 5_000 (position 14_000 then), sent 40 ms later at epoch 1_700_000_000_040
        val s = session(position = 10_000, updated = 1_000, now = 5_000)
        val o = Json.parse(MediaReport.toJson(s, true, 1_700_000_000_040, 5_040, 31, true)) as Map<*, *>
        val ses = o["session"] as Map<*, *>
        assertEquals(14_000.0, ses["positionMs"])
        assertEquals(40.0, ses["ageMs"])
        assertEquals(1_700_000_000_000.0, ses["anchorEpochMs"])
        assertEquals(31.0, o["rttMs"])
        assertEquals("playing", ses["playback"])
        assertEquals(200_000.0, ses["durationMs"])
    }
}

class ChooserTest {
    private val policy = MediaPolicy.default("com.headquarters.garth.car")

    @Test
    fun theOnePlayingWinsWhateverItsPlaceInTheList() {
        val c = SessionChooser(policy)
        val paused = session(pkg = "a.b", state = PlaybackStates.PAUSED)
        val playing = session(pkg = "org.jellyfin.mobile")
        assertEquals("org.jellyfin.mobile", c.choose(listOf(paused, playing))?.pkg)
    }

    @Test
    fun spotifyAndTheAppItselfAreLeftAlone() {
        val c = SessionChooser(policy)
        val list = listOf(session(pkg = "com.spotify.music"), session(pkg = "com.headquarters.garth.car"), session(pkg = "org.jellyfin.mobile"))
        assertEquals("org.jellyfin.mobile", c.choose(list)?.pkg)
        assertNull(c.choose(list.take(2)))
    }

    @Test
    fun pausingKeepsTheAppThatWasPlayingNotTheNextInTheList() {
        val c = SessionChooser(policy)
        val other = session(pkg = "x.y", state = PlaybackStates.PAUSED)
        val jf = session(pkg = "org.jellyfin.mobile")
        assertEquals("org.jellyfin.mobile", c.choose(listOf(other, jf))?.pkg)
        val jfPaused = session(pkg = "org.jellyfin.mobile", state = PlaybackStates.PAUSED)
        assertEquals("org.jellyfin.mobile", c.choose(listOf(other, jfPaused))?.pkg)
    }

    @Test
    fun withNothingPlayedTheMostRecentlyActiveIsChosen() {
        val c = SessionChooser(policy)
        val first = session(pkg = "first", state = PlaybackStates.PAUSED)
        val second = session(pkg = "second", state = PlaybackStates.PAUSED)
        assertEquals("first", c.choose(listOf(first, second))?.pkg)
    }

    @Test
    fun anAllowListNarrowsItAndAnEmptySessionIsIgnored() {
        val c = SessionChooser(MediaPolicy(emptySet(), setOf("only.this")))
        assertEquals("only.this", c.choose(listOf(session(pkg = "other"), session(pkg = "only.this")))?.pkg)
        val empty = SessionChooser(policy)
        assertNull(empty.choose(listOf(session(title = null, state = PlaybackStates.NONE))))
    }
}

class ReportTest {
    private val q = listOf(QueueEntry(1, "One", "A"), QueueEntry(2, "Two \"quoted\"\nline", null))

    @Test
    fun noAccessSendsNoSession() {
        val o = Json.parse(MediaReport.toJson(session(), false, 0, 0, null, true)) as Map<*, *>
        assertEquals(false, o["access"])
        assertNull(o["session"])
    }

    @Test
    fun theQueueGoesWithItsIdsAndTitlesAndIsEscaped() {
        val o = Json.parse(MediaReport.toJson(session(queue = q, active = 2), true, 0, 1_000, null, true)) as Map<*, *>
        val ses = o["session"] as Map<*, *>
        val queue = ses["queue"] as List<*>
        assertEquals(2, queue.size)
        assertEquals("Two \"quoted\"\nline", (queue[1] as Map<*, *>)["title"])
        assertEquals("A", (queue[0] as Map<*, *>)["sub"])
        assertEquals(2.0, ses["queueId"])
        assertEquals(2.0, ses["queueTotal"])
    }

    @Test
    fun aHeartbeatCarriesTheKeyButNotTheQueue() {
        val o = Json.parse(MediaReport.toJson(session(queue = q), true, 0, 1_000, null, false)) as Map<*, *>
        val ses = o["session"] as Map<*, *>
        assertFalse(ses.containsKey("queue"))
        assertEquals(MediaReport.queueKey(q, null), ses["queueKey"])
    }

    @Test
    fun theKeyChangesWithTheQueueButNotWithWhatPlays() {
        assertEquals(MediaReport.queueKey(q, 1), MediaReport.queueKey(q, 2))
        assertFalse(MediaReport.queueKey(q, 1) == MediaReport.queueKey(q.reversed(), 1))
    }

    @Test
    fun aHugeQueueIsCutToAWindowAroundTheSongPlaying() {
        val big = (1L..1200L).map { QueueEntry(it, "Song $it") }
        val w = MediaReport.window(big, 700)
        assertEquals(MediaReport.MAX_QUEUE, w.entries.size)
        assertEquals(1200, w.total)
        assertTrue(w.entries.any { it.id == 700L })
        assertEquals(599, w.offset)
        assertEquals(0, MediaReport.window(big, 3).offset)
        assertEquals(700, MediaReport.window(big, 1199).offset)
    }

    @Test
    fun longTextIsCut() {
        val o = Json.parse(MediaReport.toJson(session(title = "x".repeat(1000)), true, 0, 1_000, null, false)) as Map<*, *>
        assertEquals(MediaReport.MAX_TEXT, ((o["session"] as Map<*, *>)["title"] as String).length)
    }
}

class ChangeTest {
    @Test
    fun theFirstReadingAlwaysGoesAndAnIdenticalOneDoesNot() {
        val c = MediaChange()
        val s = session()
        assertTrue(c.needsReport(s, true))
        c.sent(s, true)
        assertFalse(c.needsReport(session(now = 1_200), true)) // time passing is no change
    }

    @Test
    fun aPauseASkipAndAQueueChangeAreChanges() {
        val c = MediaChange()
        c.sent(session(), true)
        assertTrue(c.needsReport(session(state = PlaybackStates.PAUSED), true))
        assertTrue(c.needsReport(session(title = "Other"), true))
        assertTrue(c.needsReport(session(queue = listOf(QueueEntry(1, "x"))), true))
        assertTrue(c.needsReport(session(active = 4), true))
    }

    @Test
    fun aSeekIsAChangeAndNormalPlayingIsNot() {
        val c = MediaChange()
        c.sent(session(position = 10_000, updated = 1_000, now = 1_000), true)
        // 5 s later it should be at 15 s
        assertFalse(c.needsReport(session(position = 10_000, updated = 1_000, now = 6_000), true))
        assertFalse(c.needsReport(session(position = 15_300, updated = 6_000, now = 6_000), true))
        assertTrue(c.needsReport(session(position = 90_000, updated = 6_000, now = 6_000), true))
        assertTrue(c.needsReport(session(position = 2_000, updated = 6_000, now = 6_000), true))
    }

    @Test
    fun accessChangingIsAChangeAndAFailedSendIsTriedAgain() {
        val c = MediaChange()
        c.sent(null, false)
        assertFalse(c.needsReport(null, false))
        assertTrue(c.needsReport(session(), true))
        c.forget()
        assertTrue(c.needsReport(null, false))
    }
}

class CommandTest {
    private class Recorder : MediaTransport {
        val calls = mutableListOf<String>()
        var boom = false
        private fun note(s: String) {
            if (boom) throw IllegalStateException("dead")
            calls += s
        }
        override fun play() = note("play")
        override fun pause() = note("pause")
        override fun stop() = note("stop")
        override fun skipToNext() = note("next")
        override fun skipToPrevious() = note("previous")
        override fun seekTo(positionMs: Long) = note("seek $positionMs")
        override fun skipToQueueItem(queueId: Long) = note("queue $queueId")
        override fun setShuffle(on: Boolean) = note("shuffle $on")
    }

    @Test
    fun commandsParseAndTheMalformedAreDropped() {
        assertEquals(MediaCommand.Pause("c1", "org.jellyfin.mobile"), MediaCommand.parse("""{"id":"c1","cmd":"pause","package":"org.jellyfin.mobile"}"""))
        assertEquals(MediaCommand.Seek("c2", null, 61_500), MediaCommand.parse("""{"id":"c2","cmd":"seek","positionMs":61500}"""))
        assertEquals(MediaCommand.SkipToQueueItem("c3", null, 7), MediaCommand.parse("""{"id":"c3","cmd":"skipToQueueItem","queueId":7}"""))
        assertEquals(MediaCommand.SetShuffle("c7", null, true), MediaCommand.parse("""{"id":"c7","cmd":"setShuffle","on":true}"""))
        assertNull(MediaCommand.parse("""{"id":"c8","cmd":"setShuffle"}"""))
        assertNull(MediaCommand.parse("""{"id":"c9","cmd":"setShuffle","on":"yes"}"""))
        assertNull(MediaCommand.parse("""{"id":"c4","cmd":"seek"}"""))
        assertNull(MediaCommand.parse("""{"id":"c5","cmd":"seek","positionMs":-5}"""))
        assertNull(MediaCommand.parse("""{"cmd":"pause"}"""))
        assertNull(MediaCommand.parse("""{"id":"c6","cmd":"format"}"""))
        assertNull(MediaCommand.parse("not json"))
    }

    @Test
    fun eachCommandReachesTheRightTransportCall() {
        val t = Recorder()
        val s = session(queue = listOf(QueueEntry(7, "x")))
        for (c in listOf(
            MediaCommand.Play("1", null), MediaCommand.Pause("2", null), MediaCommand.Next("3", null), MediaCommand.Previous("4", null),
            MediaCommand.Stop("5", null), MediaCommand.Seek("6", null, 5_000), MediaCommand.SkipToQueueItem("7", null, 7),
            MediaCommand.SetShuffle("8", null, true), MediaCommand.SetShuffle("9", null, false),
        )) assertEquals(CommandResult.DONE, MediaCommander.execute(c, s, t))
        assertEquals(listOf("play", "pause", "next", "previous", "stop", "seek 5000", "queue 7", "shuffle true", "shuffle false"), t.calls)
    }

    @Test
    fun playPauseFollowsTheState() {
        val t = Recorder()
        MediaCommander.execute(MediaCommand.PlayPause("1", null), session(), t)
        MediaCommander.execute(MediaCommand.PlayPause("2", null), session(state = PlaybackStates.PAUSED), t)
        assertEquals(listOf("pause", "play"), t.calls)
    }

    @Test
    fun noSessionAndAWrongAppAreAnswered() {
        val t = Recorder()
        assertEquals("no session", MediaCommander.execute(MediaCommand.Pause("1", null), null, t).result)
        assertEquals("no session", MediaCommander.execute(MediaCommand.Pause("1", null), session(), null).result)
        val wrong = MediaCommander.execute(MediaCommand.Pause("1", "other.app"), session(), t)
        assertEquals("refused", wrong.result)
        assertTrue(t.calls.isEmpty())
    }

    @Test
    fun aJumpNeedsAQueueWithThatEntry() {
        val t = Recorder()
        val noQueue = MediaCommander.execute(MediaCommand.SkipToQueueItem("1", null, 3), session(), t)
        assertEquals("refused", noQueue.result)
        assertTrue(noQueue.note!!.contains("no queue"))
        val gone = MediaCommander.execute(MediaCommand.SkipToQueueItem("2", null, 3), session(queue = listOf(QueueEntry(4, "x"))), t)
        assertEquals("refused", gone.result)
        assertTrue(t.calls.isEmpty())
    }

    @Test
    fun aSeekPastTheEndIsRefusedAndADeadSessionIsToo() {
        val t = Recorder()
        assertEquals("refused", MediaCommander.execute(MediaCommand.Seek("1", null, 250_000), session(), t).result)
        t.boom = true
        assertEquals("refused", MediaCommander.execute(MediaCommand.Next("2", null), session(), t).result)
    }

    @Test
    fun theAckIsValidJsonWithTheNoteEscaped() {
        val j = Json.parse(CommandResult.refused("it said \"no\"\n").toJson("abc")) as Map<*, *>
        assertEquals("abc", j["id"])
        assertEquals("refused", j["result"])
        assertTrue((j["note"] as String).contains("\"no\""))
    }
}

class SessionDiagTest {
    private val shuffleBit = 1L shl 21
    private val diag = SessionDiag(
        actionBits = shuffleBit or 0x1237,
        customActions = List(30) { i -> "act$i" to if (i == 0) "" else "Name \"$i\"" },
        extras = listOf("android.media.extra.A", "x".repeat(300)),
        shuffleMode = 1,
        repeatMode = 2,
        compat = "ready",
    )

    @Test
    fun theReportCarriesTheDiagnosticsBoundedAndNoSongData() {
        val o = Json.parse(MediaReport.toJson(session().copy(diag = diag), true, 0, 1_000, null, false)) as Map<*, *>
        val d = (o["session"] as Map<*, *>)["diag"] as Map<*, *>
        assertEquals((shuffleBit or 0x1237).toDouble(), d["actionBits"])
        val custom = d["customActions"] as List<*>
        assertEquals(SessionDiag.MAX_ITEMS, custom.size)
        assertEquals(mapOf("action" to "act0", "name" to ""), custom[0])
        assertEquals("Name \"1\"", (custom[1] as Map<*, *>)["name"])
        val extras = d["extras"] as List<*>
        assertEquals("android.media.extra.A", extras[0])
        assertEquals(120, (extras[1] as String).length)
        assertEquals(1.0, d["shuffleMode"])
        assertEquals(2.0, d["repeatMode"])
        assertEquals("ready", d["compat"])
    }

    @Test
    fun aSessionWithoutDiagnosticsSendsNone() {
        val o = Json.parse(MediaReport.toJson(session(), true, 0, 1_000, null, false)) as Map<*, *>
        assertNull((o["session"] as Map<*, *>)["diag"])
        val unknown = Json.parse(MediaReport.toJson(session().copy(diag = SessionDiag(0)), true, 0, 1_000, null, false)) as Map<*, *>
        val d = (unknown["session"] as Map<*, *>)["diag"] as Map<*, *>
        assertNull(d["shuffleMode"])
        assertEquals(emptyList<Any>(), d["customActions"])
    }

    @Test
    fun theTraceLineNamesTheBitsTheActionsAndTheModes() {
        val line = SessionDiag(shuffleBit or 0x37, listOf("toggle_shuffle" to "Shuffle"), listOf("k"), 0, null, "pending").traceLine("org.jellyfin.mobile")
        assertTrue(line, line.startsWith("media session org.jellyfin.mobile: actions 0x200037 [play,pause,stop,next,previous,setShuffle]"))
        assertTrue(line, line.contains("custom toggle_shuffle (Shuffle)"))
        assertTrue(line, line.contains("shuffle 0; repeat ?; compat pending"))
    }

    @Test
    fun aSongThatEndedStoppedShowsItsEndPositionAndTheQueueInTheStateLine() {
        val queue = listOf(QueueEntry(1, "A"), QueueEntry(2, "Dracula"), QueueEntry(3, "C"))
        val ended = session(state = PlaybackStates.STOPPED, position = 200_000, updated = 0, queue = queue, active = 2).copy(diag = SessionDiag(0, shuffleMode = 1, repeatMode = 0))
        val line = ended.stateTraceLine()
        assertEquals("media state org.jellyfin.mobile: stopped \"Dracula\" at 200s of 200s; queue 3 items, active #2; shuffle 1; repeat 0", line)
    }

    @Test
    fun aPlayingPositionDoesNotChangeTheStateKeyButAStopDoes() {
        val playing = session(position = 10_000, now = 1_000, updated = 1_000)
        val later = session(position = 10_000, now = 6_000, updated = 1_000)
        assertEquals(playing.stateTraceKey(), later.stateTraceKey())
        assertFalse(playing.stateTraceKey() == playing.copy(playbackState = PlaybackStates.STOPPED).stateTraceKey())
        assertFalse(playing.stateTraceLine().contains(" at "))
    }

    @Test
    fun aShuffleModeChangeIsWorthAReport() {
        val c = MediaChange()
        c.sent(session().copy(diag = diag.copy(shuffleMode = 0)), true)
        assertFalse(c.needsReport(session().copy(diag = diag.copy(shuffleMode = 0)), true))
        assertTrue(c.needsReport(session().copy(diag = diag.copy(shuffleMode = 1)), true))
        assertTrue(c.needsReport(session().copy(diag = diag.copy(shuffleMode = 0, customActions = emptyList())), true))
    }
}
