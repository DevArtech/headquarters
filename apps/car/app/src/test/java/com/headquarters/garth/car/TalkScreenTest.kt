package com.headquarters.garth.car

import android.os.Looper
import androidx.car.app.OnDoneCallback
import androidx.car.app.navigation.model.NavigationTemplate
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

    private fun template() = screen.onGetTemplate() as NavigationTemplate

    /** Turn one goes through speaking; turn two fails, reaching the error state. */
    @Test
    fun `every state has a template, a recorded loop and its own word`() {
        val seen = mutableSetOf(controller.state)
        repeat(2) {
            controller.talk()
            while (true) {
                template()
                seen += controller.state
                (pending.removeFirstOrNull() ?: break).invoke()
            }
        }
        assertEquals(VoiceState.entries.toSet(), seen)
        assertEquals(setOf("idle", "thinking", "speaking", "alert"), VoiceState.entries.map(::loopFor).toSet())
        assertEquals(VoiceState.entries.size, VoiceState.entries.map(::wordFor).toSet().size)
    }

    @Test
    fun `there is one Talk action and it drives the controller`() {
        val action = template().actionStrip!!.actions.single()
        assertEquals("Talk", action.title.toString())

        action.onClickDelegate!!.sendClick(object : OnDoneCallback {})
        shadowOf(Looper.getMainLooper()).idle()

        assertEquals(VoiceState.LISTENING, controller.state)
    }
}
