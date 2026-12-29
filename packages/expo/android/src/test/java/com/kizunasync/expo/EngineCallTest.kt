package com.kizunasync.expo

import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import kotlin.coroutines.intrinsics.COROUTINE_SUSPENDED
import kotlin.coroutines.intrinsics.intercepted
import kotlin.coroutines.intrinsics.suspendCoroutineUninterceptedOrReturn
import kotlin.coroutines.resume
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotSame
import org.junit.Test
import uniffi.kizunasync_ffi.KizunaSyncEngine
import uniffi.kizunasync_ffi.NoHandle

/** Suspends [wakes] times, each time resumed by [waker] the way UniFFI's wake callback resumes a poll. */
private class WakingEngine(
  private val waker: ExecutorService,
  private val wakeThread: Thread,
  private val wakes: Int,
  private val wakesBeforeSuspending: Boolean,
) : KizunaSyncEngine(NoHandle) {
  override suspend fun callAsync(method: String, paramsJson: String): String {
    repeat(wakes) {
      if (wakesBeforeSuspending) {
        suspendCancellableCoroutine { continuation -> waker.submit { continuation.resume(Unit) }.get() }
      } else {
        // Returning COROUTINE_SUSPENDED suspends however early the wake lands, so it resumes through the dispatcher.
        suspendCoroutineUninterceptedOrReturn<Unit> { continuation ->
          val resumable = continuation.intercepted()
          waker.execute { resumable.resume(Unit) }
          COROUTINE_SUSPENDED
        }
      }
      assertNotSame("UniFFI would re-enter its own poll", wakeThread, Thread.currentThread())
    }
    return "reply to $method $paramsJson"
  }
}

class EngineCallTest {
  @Test
  fun noCallerPollsTheEngineInsideTheNativeWakeCallback() {
    val waker = Executors.newSingleThreadExecutor { Thread(it, "engine-wake") }
    val single = Executors.newSingleThreadExecutor()
    try {
      val wakeThread = waker.submit<Thread> { Thread.currentThread() }.get()
      val callers =
        mapOf(
          "Unconfined" to Dispatchers.Unconfined,
          "Default" to Dispatchers.Default,
          "IO" to Dispatchers.IO,
          "one thread" to single.asCoroutineDispatcher(),
        )
      runBlocking {
        for ((name, caller) in callers) {
          for (wakesBeforeSuspending in listOf(true, false)) {
            for (wakes in 1..3) {
              val case = "$name caller, $wakes wakes before suspending: $wakesBeforeSuspending"
              val engine = WakingEngine(waker, wakeThread, wakes, wakesBeforeSuspending)
              val reply =
                withTimeout(5_000) {
                  withContext(caller) { engine.callFromExpo("method of $case", """{"wakes":$wakes}""") }
                }
              assertEquals(case, """reply to method of $case {"wakes":$wakes}""", reply)
            }
          }
        }
      }
    } finally {
      waker.shutdown()
      single.shutdown()
    }
  }
}
