package com.kizunasync.kizunasync

import java.lang.reflect.Modifier
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.CyclicBarrier
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineExceptionHandler
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay

class KizunaSyncSchedulerTest {
    private fun scope() = CoroutineScope(SupervisorJob() + Dispatchers.Default)

    /**
     * The app assigns these from its own thread while the loop reads them on
     * the scope's threads, so each backing field has to publish a new value.
     */
    @Test
    fun everySettingTheLoopReadsIsVolatile() {
        for (name in listOf("sync", "onError", "pollIntervalMs", "refreshSession")) {
            val field = KizunaSyncScheduler::class.java.getDeclaredField(name)
            assertTrue(Modifier.isVolatile(field.modifiers), "$name is not volatile")
        }
    }

    @Test
    fun foregroundRefreshesThenSyncs() {
        val order = CopyOnWriteArrayList<String>()
        val done = CountDownLatch(1)
        val scheduler =
            KizunaSyncScheduler(
                client = KizunaSyncClient(),
                refreshSession = {
                    order.add("refresh")
                    true
                },
                sync = {
                    order.add("sync")
                    done.countDown()
                },
                pollIntervalMs = 0,
                scope = scope(),
            )
        scheduler.notifyForeground()
        assert(done.await(2, TimeUnit.SECONDS))
        assertEquals(listOf("refresh", "sync"), order.toList())
        scheduler.stop()
    }

    @Test
    fun missingSessionSkipsSync() {
        val order = CopyOnWriteArrayList<String>()
        val done = CountDownLatch(1)
        val scheduler =
            KizunaSyncScheduler(
                client = KizunaSyncClient(),
                refreshSession = {
                    order.add("refresh")
                    done.countDown()
                    false
                },
                sync = { order.add("sync") },
                pollIntervalMs = 0,
                scope = scope(),
            )
        scheduler.wake()
        assert(done.await(2, TimeUnit.SECONDS))
        Thread.sleep(50)
        assertEquals(listOf("refresh"), order.toList())
        scheduler.stop()
    }

    @Test
    fun concurrentWakesRunAtMostTwiceWithoutOverlap() {
        val callers = 20
        val ready = CyclicBarrier(callers)
        val release = CompletableDeferred<Unit>()
        // Each wake claims the slot or books its catch-up on the caller's thread before returning.
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        val runCount = AtomicInteger(0)
        val concurrentRuns = AtomicInteger(0)
        val maxConcurrentRuns = AtomicInteger(0)
        val scheduler =
            KizunaSyncScheduler(
                client = KizunaSyncClient(),
                refreshSession = { true },
                sync = {
                    val concurrent = concurrentRuns.incrementAndGet()
                    maxConcurrentRuns.updateAndGet { current -> maxOf(current, concurrent) }
                    try {
                        if (runCount.incrementAndGet() == 1) {
                            release.await()
                        }
                    } finally {
                        concurrentRuns.decrementAndGet()
                    }
                },
                pollIntervalMs = 0,
                scope = scope,
            )
        val workers = Executors.newFixedThreadPool(callers)
        try {
            val wakes =
                List(callers) {
                    workers.submit {
                        ready.await(5, TimeUnit.SECONDS)
                        scheduler.wake()
                    }
                }
            wakes.forEach { it.get(5, TimeUnit.SECONDS) }
            assertEquals(1, runCount.get())
            assertEquals(1, concurrentRuns.get())
            release.complete(Unit)
            assertEquals(2, runCount.get())
            assertEquals(1, maxConcurrentRuns.get())
            assertEquals(0, concurrentRuns.get())
            assertEquals(KizunaSyncSyncPhase.Idle, scheduler.health().phase)
        } finally {
            workers.shutdownNow()
            scope.cancel()
            scheduler.stop()
            assertTrue(workers.awaitTermination(5, TimeUnit.SECONDS))
        }
    }

    @Test
    fun aWakeRacingSettlementAlwaysStartsExactlyOneMoreRun() {
        val client = KizunaSyncClient()
        val worker = Executors.newSingleThreadExecutor()
        val barrier = CyclicBarrier(2)
        // Both the wake and the suspended attempt resume on their caller's thread.
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        try {
            for (reason in KizunaSyncWakeReason.entries) {
                repeat(200) { round ->
                    val release = CompletableDeferred<Unit>()
                    val runs = AtomicInteger()
                    val active = AtomicInteger()
                    val peak = AtomicInteger()
                    val scheduler =
                        KizunaSyncScheduler(
                            client = client,
                            refreshSession = { true },
                            sync = {
                                val count = active.incrementAndGet()
                                peak.updateAndGet { maxOf(it, count) }
                                if (runs.incrementAndGet() == 1) {
                                    release.await()
                                }
                                active.decrementAndGet()
                            },
                            pollIntervalMs = 0,
                            scope = scope,
                        )
                    scheduler.wake()
                    if (reason == KizunaSyncWakeReason.Poll) {
                        // A second tick either stalls this attempt or starts the next one.
                        scheduler.wake(reason)
                    }
                    assertEquals(1, runs.get())
                    val wake = worker.submit {
                        barrier.await(5, TimeUnit.SECONDS)
                        scheduler.wake(reason)
                    }
                    barrier.await(5, TimeUnit.SECONDS)
                    release.complete(Unit)
                    wake.get(5, TimeUnit.SECONDS)
                    val case = "$reason, round $round"
                    assertEquals(2, runs.get(), case)
                    assertEquals(1, peak.get(), case)
                    assertEquals(0, scheduler.health().consecutiveFailures, case)
                    assertEquals(KizunaSyncSyncPhase.Idle, scheduler.health().phase, case)
                }
            }
        } finally {
            worker.shutdown()
            scope.cancel()
        }
    }

    @Test
    fun aThrowingHealthListenerCannotStrandTheSlotOrCancelACatchUp() {
        for (phase in listOf(KizunaSyncSyncPhase.Syncing, KizunaSyncSyncPhase.Idle)) {
            val failure = IllegalStateException("listener failed at $phase")
            val errors = mutableListOf<Throwable>()
            val scope = CoroutineScope(
                SupervisorJob() + Dispatchers.Unconfined + CoroutineExceptionHandler { _, error -> errors.add(error) },
            )
            val release = CompletableDeferred<Unit>()
            var runs = 0
            val scheduler =
                KizunaSyncScheduler(
                    client = KizunaSyncClient(),
                    refreshSession = { true },
                    sync = {
                        runs += 1
                        release.await()
                    },
                    pollIntervalMs = 0,
                    scope = scope,
                )
            var armed = false
            val unsubscribe = scheduler.onHealth { health ->
                if (armed && health.phase == phase) {
                    armed = false
                    throw failure
                }
            }
            try {
                armed = phase == KizunaSyncSyncPhase.Syncing
                scheduler.wake()
                if (phase == KizunaSyncSyncPhase.Idle) {
                    scheduler.wake()
                    armed = true
                }
                release.complete(Unit)
                assertEquals(listOf<Throwable>(failure), errors)
                assertEquals(KizunaSyncSyncPhase.Idle, scheduler.health().phase)
                assertEquals(if (phase == KizunaSyncSyncPhase.Idle) 2 else 0, runs)
                val before = runs
                scheduler.wake()
                assertEquals(before + 1, runs)
            } finally {
                unsubscribe()
                scope.cancel()
            }
        }
    }

    @Test
    fun healthTracksSuccessAndFailure() {
        val done = CountDownLatch(1)
        val scheduler =
            KizunaSyncScheduler(
                client = KizunaSyncClient(),
                refreshSession = { true },
                sync = {
                    done.countDown()
                    throw KizunaSyncError.Engine("REMOTE_UNAVAILABLE", "offline")
                },
                pollIntervalMs = 0,
                scope = scope(),
            )
        assertEquals(KizunaSyncSyncPhase.Idle, scheduler.health().phase)
        scheduler.wake()
        assert(done.await(2, TimeUnit.SECONDS))
        Thread.sleep(50)
        assertEquals(1, scheduler.health().consecutiveFailures)
        assertEquals(KizunaSyncSyncPhase.Backoff, scheduler.health().phase)
        scheduler.stop()
    }

    @Test
    fun backoffGrowsAfterAFailureAndResetsAfterASuccess() {
        val failing = AtomicBoolean(false)
        val settled = CopyOnWriteArrayList<String>()
        val scheduler =
            KizunaSyncScheduler(
                client = KizunaSyncClient(),
                refreshSession = { true },
                sync = {
                    if (failing.get()) {
                        settled.add("fail")
                        throw KizunaSyncError.Engine("REMOTE_UNAVAILABLE", "offline")
                    }
                    settled.add("ok")
                },
                pollIntervalMs = 4_000L,
                scope = scope(),
                jitterSource = { 0.0 },
            )
        scheduler.start()
        Thread.sleep(80)
        val base = assertNotNull(scheduler.health().nextAttemptAt) - System.currentTimeMillis()
        assertTrue(base in 1_500..2_100, "the base arm is half the interval, got $base")
        assertEquals(listOf("ok"), settled.toList(), "the start attempt succeeded")

        failing.set(true)
        scheduler.wake()
        Thread.sleep(250)
        assertEquals(1, scheduler.health().consecutiveFailures)
        val grown = assertNotNull(scheduler.health().nextAttemptAt) - System.currentTimeMillis()
        assertTrue(grown in 3_500..4_100, "one failure doubles the delay, got $grown")

        failing.set(false)
        scheduler.wake()
        Thread.sleep(250)
        assertEquals(0, scheduler.health().consecutiveFailures)
        val reset = assertNotNull(scheduler.health().nextAttemptAt) - System.currentTimeMillis()
        assertTrue(reset in 1_500..2_100, "a success re-arms at the base interval, got $reset")
        assertEquals(listOf("ok", "fail", "ok"), settled.toList())
        scheduler.stop()
    }

    @Test
    fun stopClearsTheArmedAttemptAndPublishes() {
        val published = CopyOnWriteArrayList<KizunaSyncSyncHealth>()
        val scheduler =
            KizunaSyncScheduler(
                client = KizunaSyncClient(),
                refreshSession = { true },
                sync = {},
                pollIntervalMs = 4_000L,
                scope = scope(),
            )
        val unsubscribe = scheduler.onHealth { health -> published.add(health) }
        scheduler.start()
        Thread.sleep(80)
        assertNotNull(scheduler.health().nextAttemptAt)
        scheduler.stop()
        assertNull(scheduler.health().nextAttemptAt)
        assertNull(published.last().nextAttemptAt, "stop() publishes the disarmed snapshot")
        unsubscribe()
    }

    @Test
    fun twoTicksOnOneAttemptCountAFailureAndBookACatchUpRun() {
        val gate = CountDownLatch(1)
        val runs = AtomicInteger(0)
        val scheduler =
            KizunaSyncScheduler(
                client = KizunaSyncClient(),
                refreshSession = { true },
                sync = {
                    runs.incrementAndGet()
                    while (gate.count > 0L) {
                        delay(5)
                    }
                },
                pollIntervalMs = 300L,
                scope = scope(),
                jitterSource = { 0.999999 },
            )
        scheduler.start()
        // The start attempt takes the slot; the ticks at ~300 and ~600 find it busy, and the second calls it wedged.
        Thread.sleep(800)
        assertEquals(KizunaSyncSyncPhase.Stalled, scheduler.health().phase)
        assertEquals(1, scheduler.health().consecutiveFailures)
        scheduler.stop()
        gate.countDown()
        Thread.sleep(500)
        assertEquals(2, runs.get(), "a stall books exactly one catch-up run")
    }

    @Test
    fun theMonitorRunsForAsLongAsTheSchedulerDoes() {
        val monitor = FakePathMonitor()
        val scheduler =
            KizunaSyncScheduler(
                client = KizunaSyncClient(),
                refreshSession = { true },
                sync = {},
                pollIntervalMs = 0,
                pathMonitor = monitor,
                scope = scope(),
            )
        assertFalse(monitor.started.get())
        scheduler.start()
        assertTrue(monitor.started.get())
        assertEquals(KizunaSyncSyncPhase.Offline, scheduler.health().phase)
        scheduler.stop()
        assertFalse(monitor.started.get())
    }

    @Test
    fun theForegroundSourceWakesTheLoopAndStopReleasesIt() {
        val source = FakeForegroundSource()
        val runs = AtomicInteger(0)
        val started = CountDownLatch(1)
        val done = CountDownLatch(2)
        val scheduler =
            KizunaSyncScheduler(
                client = KizunaSyncClient(),
                refreshSession = { true },
                sync = {
                    runs.incrementAndGet()
                    started.countDown()
                    done.countDown()
                },
                pollIntervalMs = 0,
                scope = scope(),
                foregroundSource = source,
            )
        assertFalse(source.started.get(), "nothing is observed before start()")
        scheduler.start()
        assertTrue(source.started.get())
        assertTrue(started.await(2, TimeUnit.SECONDS), "start runs one attempt")
        Thread.sleep(50)

        source.report()
        assertTrue(done.await(2, TimeUnit.SECONDS), "a return to the front syncs")

        scheduler.stop()
        assertFalse(source.started.get(), "stop() releases the registration")
        source.report()
        Thread.sleep(100)
        assertEquals(2, runs.get(), "a late report from a released source wakes nothing")
    }

    @Test
    fun theRealtimePortSubscribesToEveryConfiguredTable() {
        val port = FakeRealtimeWakeup()
        val started = CountDownLatch(1)
        val done = CountDownLatch(2)
        val scheduler =
            KizunaSyncScheduler(
                client = KizunaSyncClient(),
                refreshSession = { true },
                sync = {
                    started.countDown()
                    done.countDown()
                },
                pollIntervalMs = 0,
                scope = scope(),
                realtime = port,
                realtimeTables = listOf("todos", "lists"),
            )
        scheduler.start()
        assertEquals(listOf("kizunasync:todos", "kizunasync:lists"), port.topics)
        assertTrue(started.await(2, TimeUnit.SECONDS), "start runs one attempt")
        Thread.sleep(50)

        port.deliver()
        assertTrue(done.await(2, TimeUnit.SECONDS), "a realtime message is one sync")

        scheduler.stop()
        assertTrue(port.cancelled.get(), "stop() cancels the subscription")
    }

    @Test
    fun aRealtimePortWithNoTableIsNotSubscribed() {
        val port = FakeRealtimeWakeup()
        val scheduler =
            KizunaSyncScheduler(
                client = KizunaSyncClient(),
                refreshSession = { true },
                sync = {},
                pollIntervalMs = 0,
                scope = scope(),
                realtime = port,
            )
        scheduler.start()
        assertTrue(port.topics.isEmpty(), "a doorbell with nothing to watch holds no channel")
        scheduler.stop()
    }

    @Test
    fun needsResetIsReadAfterEveryAttemptAndPublished() {
        val blocked = AtomicBoolean(false)
        val first = CountDownLatch(1)
        val scheduler =
            KizunaSyncScheduler(
                client = KizunaSyncClient(),
                refreshSession = { true },
                sync = { first.countDown() },
                pollIntervalMs = 0,
                scope = scope(),
                needsResetSource = { blocked.get() },
            )
        assertFalse(scheduler.health().needsReset, "nothing is known before the first attempt")

        scheduler.wake()
        assertTrue(first.await(2, TimeUnit.SECONDS))
        Thread.sleep(100)
        assertFalse(scheduler.health().needsReset)

        blocked.set(true)
        scheduler.wake()
        Thread.sleep(300)
        assertTrue(
            scheduler.health().needsReset,
            "the checkpoint's soft block reaches the snapshot",
        )
        scheduler.stop()
    }

    @Test
    fun aSchedulerWithoutANeedsResetSourceReportsFalse() {
        val done = CountDownLatch(1)
        val scheduler =
            KizunaSyncScheduler(
                client = KizunaSyncClient(),
                refreshSession = { true },
                sync = { done.countDown() },
                pollIntervalMs = 0,
                scope = scope(),
            )
        scheduler.wake()
        assertTrue(done.await(2, TimeUnit.SECONDS))
        Thread.sleep(100)
        assertFalse(scheduler.health().needsReset)
        scheduler.stop()
    }
}

/** Stands in for `KizunaSyncConnectivityPathMonitor`, which needs an Android SDK. */
private class FakePathMonitor : KizunaSyncPathMonitor {
    val started = AtomicBoolean(false)
    private var onSatisfied: ((Boolean) -> Unit)? = null

    override fun start(onSatisfied: (Boolean) -> Unit) {
        started.set(true)
        this.onSatisfied = onSatisfied
    }

    override fun stop() {
        started.set(false)
        onSatisfied = null
    }

    fun report(satisfied: Boolean) {
        onSatisfied?.invoke(satisfied)
    }
}

/** Stands in for `KizunaSyncProcessForegroundSource`, which needs an Android SDK. */
private class FakeForegroundSource : KizunaSyncForegroundSource {
    val started = AtomicBoolean(false)
    private var onForeground: (() -> Unit)? = null

    override fun start(onForeground: () -> Unit) {
        started.set(true)
        this.onForeground = onForeground
    }

    override fun stop() {
        started.set(false)
        onForeground = null
    }

    fun report() {
        onForeground?.invoke()
    }
}

/** Stands in for the app's own Supabase channel. */
private class FakeRealtimeWakeup : KizunaSyncRealtimeWakeup {
    var topics: List<String> = emptyList()
        private set
    val cancelled = AtomicBoolean(false)
    private var onWake: (() -> Unit)? = null

    override fun subscribe(topics: List<String>, onWake: () -> Unit): KizunaSyncRealtimeSubscription {
        this.topics = topics
        this.onWake = onWake
        cancelled.set(false)
        return KizunaSyncRealtimeSubscription {
            cancelled.set(true)
            this.onWake = null
        }
    }

    fun deliver() {
        onWake?.invoke()
    }
}
