package com.kizunasync.expo

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotSame
import org.junit.Test
import uniffi.kizunasync_ffi.KizunaSyncEngine
import uniffi.kizunasync_ffi.NoHandle

class EngineCallTest {
  @Test
  fun anUnconfinedCallerDoesNotPollInsideTheNativeWakeCallback() = runBlocking {
    val callbackThread = Thread.currentThread()
    val wake = CompletableDeferred<Unit>()
    val engine = object : KizunaSyncEngine(NoHandle) {
      override suspend fun callAsync(method: String, paramsJson: String): String {
        wake.await()
        assertNotSame("UniFFI would re-enter its own poll", callbackThread, Thread.currentThread())
        assertEquals("checkpoint", method)
        assertEquals("{}", paramsJson)
        return "reply"
      }
    }

    val reply = async(Dispatchers.Unconfined, start = CoroutineStart.UNDISPATCHED) {
      engine.callFromExpo("checkpoint", "{}")
    }
    wake.complete(Unit)
    assertEquals("reply", reply.await())
  }
}
