package com.kizunasync.kizunasync

import kotlin.coroutines.cancellation.CancellationException
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.fail
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineExceptionHandler
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestCoroutineScheduler
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import uniffi.kizunasync_ffi.EventObserver
import uniffi.kizunasync_ffi.KizunaSyncEngine
import uniffi.kizunasync_ffi.NoHandle

private enum class Step { Tick, SettleOk, SettleFail, Wake, PathDown, PathUp, LateReport, StopOrStart, NextInterval }

private val FRACTIONS = listOf(0.0, 0.5, 0.25, 0.999999, 0.75)
private val INTERVALS_MS = listOf(8_000L, 45_000L, 0L)

/** Accepts the event subscription and never emits. */
private class SilentEngine : KizunaSyncEngine(NoHandle) {
    override fun subscribe(observer: EventObserver): ULong = 7uL

    override fun unsubscribe(subscriptionId: ULong) {}
}

/** Keeps its callback after `stop()`, so a report already in flight can still arrive. */
private class LatePathMonitor : KizunaSyncPathMonitor {
    private var callback: ((Boolean) -> Unit)? = null
    private var retired: ((Boolean) -> Unit)? = null

    override fun start(onSatisfied: (Boolean) -> Unit) {
        callback = onSatisfied
    }

    override fun stop() {
        retired = callback
        callback = null
    }

    fun report(satisfied: Boolean) {
        callback?.invoke(satisfied)
    }

    fun reportAfterStop(satisfied: Boolean) {
        retired?.invoke(satisfied)
    }
}

/** What the scheduler reference pages say the loop does, folded over the steps alone. */
private class Contract {
    var isRunning = false
    var intervalMs = INTERVALS_MS.first()
    var isInFlight = false
    var started = 0
    var streak = 0
    var lastError: Pair<String?, String>? = null
    val thrown = mutableListOf<Throwable>()
    private var isGateOpen = true
    private var isCatchUpOwed = false
    private var ticksOnAttempt = 0
    private var intervals = 0

    /** A base of 8 s grows to 16 and 30 s with the streak; a base of 45 s is already past the ceiling. */
    fun delayMs(): Long = if (intervalMs == 45_000L) 45_000L else listOf(8_000L, 16_000L, 30_000L)[minOf(streak, 2)]

    val isOffline: Boolean get() = !isGateOpen
    val isStalled: Boolean get() = isGateOpen && isInFlight && ticksOnAttempt >= 2

    fun start() {
        isRunning = true
        isGateOpen = false
        wake()
    }

    fun stop() {
        isRunning = false
        isGateOpen = true
    }

    fun nextInterval(): Long {
        intervalMs = INTERVALS_MS[++intervals % INTERVALS_MS.size]
        return intervalMs
    }

    /** A wake that is not a poll tick. */
    fun wake() {
        streak = 0
        lastError = null
        attempt()
    }

    fun tick() {
        if (!isGateOpen) {
            return
        }
        if (!isInFlight) {
            begin()
        } else if (++ticksOnAttempt == 2) {
            streak += 1
            isCatchUpOwed = true
        }
    }

    fun report(satisfied: Boolean) {
        if (!isRunning) {
            return
        }
        val resumes = satisfied && !isGateOpen
        isGateOpen = satisfied
        if (resumes) {
            wake()
        }
    }

    fun settle(failure: Throwable?) {
        isInFlight = false
        if (failure == null) {
            streak = 0
            lastError = null
        } else {
            streak += 1
            thrown.add(failure)
            val engine = failure as? KizunaSyncError.Engine
            lastError = engine?.code to (engine?.detail ?: failure.message.orEmpty())
        }
        if (isCatchUpOwed) {
            isCatchUpOwed = false
            attempt()
        }
    }

    private fun attempt() {
        if (!isGateOpen) {
            return
        }
        if (isInFlight) {
            isCatchUpOwed = true
        } else {
            begin()
        }
    }

    private fun begin() {
        isInFlight = true
        ticksOnAttempt = 0
        started += 1
    }
}

/** One scheduler on virtual time, driven step by step beside its [Contract]. */
@OptIn(ExperimentalCoroutinesApi::class)
private class Loop(private val steps: List<Step>) {
    private val contract = Contract()
    private val time = TestCoroutineScheduler()
    private val monitor = LatePathMonitor()
    private val uncaught = mutableListOf<Throwable>()
    private val reported = mutableListOf<Throwable>()
    private val attempts = mutableListOf<CompletableDeferred<Throwable?>>()
    private var started = 0
    private var draws = 0
    private var fraction = 0.0
    private var drawnBetween = LongRange.EMPTY
    private val scope =
        CoroutineScope(
            SupervisorJob() + StandardTestDispatcher(time) +
                CoroutineExceptionHandler { _, failure -> uncaught.add(failure) },
        )
    private val scheduler =
        KizunaSyncScheduler(
            client = KizunaSyncClient(SilentEngine()),
            refreshSession = { true },
            sync = {
                val attempt = CompletableDeferred<Throwable?>()
                started += 1
                attempts.add(attempt)
                val failure =
                    try {
                        attempt.await()
                    } finally {
                        attempts.remove(attempt)
                    }
                failure?.let { throw it }
            },
            pollIntervalMs = contract.intervalMs,
            pathMonitor = monitor,
            onError = { reported.add(it) },
            scope = scope,
            jitterSource = {
                fraction = FRACTIONS[draws++ % FRACTIONS.size]
                fraction
            },
        )

    fun run() {
        perform("start") {
            contract.start()
            scheduler.start()
        }
        perform("path up") {
            contract.report(true)
            monitor.report(true)
        }
        for (step in steps) {
            perform(step.name) { take(step) }
        }
        scope.cancel()
    }

    private fun armedDelayMs(): Long {
        val half = contract.delayMs() / 2
        return half + (fraction * half).toLong()
    }

    private fun take(step: Step) {
        when (step) {
            Step.Tick ->
                if (contract.isRunning && contract.intervalMs > 0) {
                    val waitMs = armedDelayMs()
                    contract.tick()
                    val drawn = draws
                    time.advanceTimeBy(waitMs)
                    time.runCurrent()
                    holds(1, step.name, draws > drawn) { "the tick armed no next attempt" }
                }
            Step.SettleOk -> settle(null)
            Step.SettleFail -> settle(nextFailure())
            Step.Wake -> {
                contract.wake()
                scheduler.wake(KizunaSyncWakeReason.Doorbell)
            }
            Step.PathDown -> {
                contract.report(false)
                monitor.report(false)
            }
            Step.PathUp -> {
                contract.report(true)
                monitor.report(true)
            }
            Step.LateReport -> monitor.reportAfterStop(contract.isOffline)
            Step.StopOrStart ->
                if (contract.isRunning) {
                    contract.stop()
                    scheduler.stop()
                } else {
                    contract.start()
                    scheduler.start()
                }
            Step.NextInterval -> scheduler.pollIntervalMs = contract.nextInterval()
        }
    }

    private fun nextFailure(): Throwable {
        val text = "failure ${contract.thrown.size}"
        return when (contract.thrown.size % 3) {
            0 -> KizunaSyncError.Engine("STORE", text)
            1 -> IllegalStateException(text)
            else -> AssertionError(text)
        }
    }

    private fun settle(failure: Throwable?) {
        if (!contract.isInFlight) {
            return
        }
        contract.settle(failure)
        attempts.firstOrNull()?.complete(failure)
    }

    private fun perform(name: String, action: () -> Unit) {
        val before = System.currentTimeMillis()
        val drawn = draws
        action()
        time.runCurrent()
        if (draws != drawn) {
            // The wall clock can be corrected backwards between the two reads.
            drawnBetween = before - 50..System.currentTimeMillis() + 50
        }
        check(name)
    }

    private fun holds(rule: Int, step: String, condition: Boolean, detail: () -> String) {
        if (!condition) {
            fail("rule $rule after $step of start, path up, ${steps.joinToString()}: ${detail()}")
        }
    }

    private fun check(step: String) {
        val health = scheduler.health()
        val next = health.nextAttemptAt
        if (!contract.isRunning || contract.intervalMs == 0L) {
            holds(1, step, next == null) { "nothing to arm, yet $next is reported" }
        } else {
            val armedAt = next?.minus(armedDelayMs())
            holds(1, step, armedAt != null && armedAt in drawnBetween) {
                "armed at $armedAt for a delay of ${armedDelayMs()} ms, drawn between $drawnBetween"
            }
        }
        holds(2, step, (health.phase == KizunaSyncSyncPhase.Offline) == contract.isOffline) {
            "phase ${health.phase}, offline expected ${contract.isOffline}"
        }
        holds(3, step, health.consecutiveFailures == contract.streak) {
            "streak ${health.consecutiveFailures}, expected ${contract.streak}"
        }
        holds(3, step, (health.phase == KizunaSyncSyncPhase.Stalled) == contract.isStalled) {
            "phase ${health.phase}, stalled expected ${contract.isStalled}"
        }
        holds(4, step, started == contract.started && attempts.size == if (contract.isInFlight) 1 else 0) {
            "$started syncs started with ${attempts.size} in flight, expected ${contract.started}"
        }
        holds(5, step, reported == contract.thrown && uncaught.isEmpty()) {
            "onError got $reported, expected ${contract.thrown}; uncaught $uncaught"
        }
        val lastError = health.lastError?.let { it.code to it.message }
        holds(5, step, lastError == contract.lastError) { "lastError $lastError, expected ${contract.lastError}" }
        holds(5, step, health.lastError?.at != 0L) { "lastError carries no time" }
    }
}

class KizunaSyncSchedulerPropertyTest {
    @OptIn(ExperimentalCoroutinesApi::class)
    @Test
    fun cancellingSyncPreservesTheLastResultAndFreesTheSlot() = runTest {
        for (failures in 0..3) {
            var runs = 0
            val scheduler =
                KizunaSyncScheduler(
                    client = KizunaSyncClient(SilentEngine()),
                    refreshSession = { true },
                    sync = {
                        runs += 1
                        when {
                            runs <= failures -> error("offline")
                            runs <= failures + 3 -> throw CancellationException("sync cancelled")
                            else -> Unit
                        }
                    },
                    pollIntervalMs = 0,
                    scope = this,
                )
            repeat(failures) {
                scheduler.wake(KizunaSyncWakeReason.Poll)
                runCurrent()
            }
            val before = scheduler.health()
            assertEquals(failures, before.consecutiveFailures)
            repeat(3) { index ->
                scheduler.wake(KizunaSyncWakeReason.Poll)
                runCurrent()
                assertEquals(before, scheduler.health(), "cancellation $index after $failures failures")
                assertEquals(failures + index + 1, runs)
            }
            scheduler.wake(KizunaSyncWakeReason.Poll)
            runCurrent()
            assertEquals(failures + 4, runs)
            assertEquals(KizunaSyncSyncPhase.Idle, scheduler.health().phase)
            assertNotNull(scheduler.health().lastSuccessAt)
        }
    }

    @OptIn(ExperimentalCoroutinesApi::class)
    @Test
    fun cancellingACheckpointReadAlwaysReleasesTheAttempt() = runTest {
        for (cancelAt in 1..3) {
            var runs = 0
            var reads = 0
            val errors = mutableListOf<Throwable>()
            val scheduler =
                KizunaSyncScheduler(
                    client = KizunaSyncClient(SilentEngine()),
                    refreshSession = { true },
                    sync = { runs += 1 },
                    pollIntervalMs = 0,
                    scope = this,
                    onError = { errors.add(it) },
                    needsResetSource = {
                        reads += 1
                        if (reads == cancelAt) {
                            throw CancellationException("checkpoint cancelled")
                        }
                        reads % 2 == 1
                    },
                )
            var lastAnswer = false
            for (attempt in 1..4) {
                scheduler.wake()
                runCurrent()
                if (attempt != cancelAt) {
                    lastAnswer = attempt % 2 == 1
                }
                val case = "attempt $attempt, cancelled read $cancelAt"
                val health = scheduler.health()
                assertEquals(attempt, runs, case)
                assertEquals(attempt, reads, case)
                assertEquals(KizunaSyncSyncPhase.Idle, health.phase, case)
                assertEquals(lastAnswer, health.needsReset, case)
                assertEquals(emptyList(), errors, case)
            }
        }
    }

    @Test
    fun everySequenceOfWakesFailuresAndPathReportsKeepsTheLoopHonest() {
        // Shortest first, so the first sequence that fails is already minimal.
        var sequences = listOf(emptyList<Step>())
        var cases = 0
        repeat(4) {
            sequences = sequences.flatMap { prefix -> Step.entries.map { prefix + it } }
            sequences.forEach { Loop(it).run() }
            cases += sequences.size
        }
        assertEquals(7380, cases)
        // Longer than the enumeration: a wake between two ticks of one attempt, before and after it stalls.
        Loop(listOf(Step.Tick, Step.Wake, Step.Tick)).run()
        Loop(listOf(Step.Tick, Step.Tick, Step.Wake, Step.Tick, Step.Tick)).run()
    }
}
