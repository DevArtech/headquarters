package com.headquarters.garth.car

import android.os.Looper
import androidx.car.app.OnDoneCallback
import androidx.car.app.model.Action
import androidx.car.app.model.PaneTemplate
import androidx.car.app.testing.TestCarContext
import androidx.test.core.app.ApplicationProvider
import com.headquarters.garth.car.voice.AudioFocusGate
import com.headquarters.garth.car.voice.Cancellable
import com.headquarters.garth.car.voice.FakeReplyPlayer
import com.headquarters.garth.car.voice.FakeTurnBackend
import com.headquarters.garth.car.voice.FakeVoiceCapture
import com.headquarters.garth.car.voice.Scheduler
import com.headquarters.garth.car.voice.ToneCues
import com.headquarters.garth.car.voice.VoiceController
import com.headquarters.garth.car.voice.VoiceState
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf

/** Builds the real template with the real library, which enforces its constraints as it builds. */
@RunWith(RobolectricTestRunner::class)
class TalkScreenTest {
    private val pending = ArrayDeque<() -> Unit>()
    private val scheduler = Scheduler { _, task ->
        pending.addLast(task)
        Cancellable { pending.remove(task) }
    }
    private val controller = VoiceController(
        capture = FakeVoiceCapture(scheduler),
        backend = FakeTurnBackend(scheduler, failEveryNthTurn = 2),
        player = FakeReplyPlayer(scheduler),
        cues = object : ToneCues {
            override fun listeningStarted() = Unit
            override fun listeningStopped() = Unit
        },
        focus = object : AudioFocusGate {
            override fun acquire(onLost: () -> Unit) = true
            override fun release() = Unit
        },
        scheduler = scheduler,
    )
    private val screen = TalkScreen(TestCarContext.createCarContext(ApplicationProvider.getApplicationContext()), controller)

    private fun pane() = (screen.onGetTemplate() as PaneTemplate).pane

    /** Turn one goes through speaking; turn two fails, reaching the error state. */
    @Test
    fun `in all six states only the image differs, so each change counts as a refresh`() {
        val rowTitles = pane().rows.map { it.title.toString() }
        val templateTitle = (screen.onGetTemplate() as PaneTemplate).header?.title
        val images = mutableMapOf(controller.state to pane().image)

        repeat(2) {
            controller.talk()
            while (true) {
                assertEquals(rowTitles, pane().rows.map { it.title.toString() })
                assertEquals(templateTitle, (screen.onGetTemplate() as PaneTemplate).header?.title)
                images[controller.state] = pane().image
                (pending.removeFirstOrNull() ?: break).invoke()
            }
        }

        assertEquals(VoiceState.entries.toSet(), images.keys)
        assertEquals(VoiceState.entries.size, images.values.toSet().size)
    }

    @Test
    fun `there is one primary Talk action and it drives the controller`() {
        val action = pane().actions.single()
        assertEquals("Talk", action.title.toString())
        assertEquals(Action.FLAG_PRIMARY, action.flags and Action.FLAG_PRIMARY)

        action.onClickDelegate!!.sendClick(object : OnDoneCallback {})
        shadowOf(Looper.getMainLooper()).idle()

        assertEquals(VoiceState.LISTENING, controller.state)
    }
}
