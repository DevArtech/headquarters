package com.headquarters.garth.car.voice

import org.junit.Test
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue

class CarConnectGateTest {
    private val minute = 60_000L

    @Test
    fun `the first connection sends`() {
        assertTrue(CarConnectGate().connected(0))
    }

    @Test
    fun `a second connected signal in the same drive does not send`() {
        val gate = CarConnectGate()
        assertTrue(gate.connected(0))
        assertFalse(gate.connected(30 * minute))
    }

    @Test
    fun `a drop and return within ten minutes does not send again`() {
        val gate = CarConnectGate()
        assertTrue(gate.connected(0))
        gate.disconnected()
        assertFalse(gate.connected(3 * minute))
    }

    @Test
    fun `a new drive after ten minutes sends`() {
        val gate = CarConnectGate()
        assertTrue(gate.connected(0))
        gate.disconnected()
        assertTrue(gate.connected(10 * minute))
    }

    @Test
    fun `a suppressed return still counts as a drive, so it does not retry later in that drive`() {
        val gate = CarConnectGate()
        gate.connected(0)
        gate.disconnected()
        assertFalse(gate.connected(2 * minute))
        assertFalse(gate.connected(20 * minute))
    }

    @Test
    fun `the event body is plain booleans`() {
        assertEquals("{\"mediaPlaying\":true,\"inCall\":false}", CarConnected(mediaPlaying = true, inCall = false).toJson())
    }
}
