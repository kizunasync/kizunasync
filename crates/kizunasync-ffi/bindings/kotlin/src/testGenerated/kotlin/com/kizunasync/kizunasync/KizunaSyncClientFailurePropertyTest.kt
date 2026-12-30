package com.kizunasync.kizunasync

import java.lang.reflect.Modifier
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicInteger
import kotlin.coroutines.Continuation
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue
import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import uniffi.kizunasync_ffi.AttachmentListener
import uniffi.kizunasync_ffi.EventObserver
import uniffi.kizunasync_ffi.FfiAttachmentStatus
import uniffi.kizunasync_ffi.FfiCheckpoint
import uniffi.kizunasync_ffi.FfiFromFileResult
import uniffi.kizunasync_ffi.FfiRejection
import uniffi.kizunasync_ffi.KizunaSyncEngine
import uniffi.kizunasync_ffi.KizunaSyncEngineInterface
import uniffi.kizunasync_ffi.KizunaSyncFfiException
import uniffi.kizunasync_ffi.NoHandle

private val ENGINE_METHODS_THE_CLIENT_NEVER_CALLS = setOf("query", "callAsync")

/**
 * Throws the generated failure from every method, and alternates it with the
 * refusal envelope on `call`. While [opens] is set, `create`, `subscribe` and
 * `watch` succeed, so a test reaches `from` and the release closures.
 */
private class FailureEngine(
    private val code: String,
    private val msg: String,
    private val turns: AtomicInteger,
    private val opens: Boolean = false,
    private val releaseFailure: Throwable = KizunaSyncFfiException.Engine(code, msg),
) : KizunaSyncEngine(NoHandle) {
    val calls = AtomicInteger(0)
    val releases = AtomicInteger(0)

    private fun fail(): Nothing {
        calls.incrementAndGet()
        throw KizunaSyncFfiException.Engine(code, msg)
    }

    private fun failRelease(): Nothing {
        releases.incrementAndGet()
        throw releaseFailure
    }

    override fun create(configJson: String) {
        if (!opens) {
            fail()
        }
    }

    override fun call(method: String, paramsJson: String): String {
        // The client replaces an empty envelope message with its own text, so that one is only thrown.
        if (msg.isEmpty() || turns.incrementAndGet() % 2 == 1) {
            fail()
        }
        val refusal = JSONObject().put("code", code).put("message", msg)
        return JSONObject().put("ok", false).put("error", refusal).toString()
    }

    override fun subscribe(observer: EventObserver): ULong = if (opens) 1uL else fail()

    override fun watch(reference: String, listener: AttachmentListener): ULong = if (opens) 2uL else fail()

    override fun unsubscribe(subscriptionId: ULong): Unit = failRelease()

    override fun unwatch(watchId: ULong): Unit = failRelease()

    override fun apply(mutationJson: String): Unit = fail()

    override fun applyWhere(
        table: String,
        op: String,
        filtersJson: String,
        columnsJson: String,
        transformsJson: String,
        preconditionJson: String,
        optionsJson: String,
    ): List<String> = fail()

    override fun queryTable(table: String, planJson: String): String = fail()

    override fun sync(): Unit = fail()

    override fun pullOnce(): Unit = fail()

    override fun pushOnce(): Unit = fail()

    override fun outboxDepth(): UInt = fail()

    override fun setAccessToken(token: String?): Unit = fail()

    override fun setBucket(paramsJson: String): Unit = fail()

    override fun rejections(includeDismissed: Boolean): List<FfiRejection> = fail()

    override fun dismissRejection(mutationId: String): Boolean = fail()

    override fun reset(): List<String> = fail()

    override fun checkpoint(): FfiCheckpoint = fail()

    override fun seedCheckpoint(cursor: String): Unit = fail()

    override fun fromFile(
        table: String,
        column: String,
        pk: String,
        sourcePath: String,
        mediaType: String?,
    ): FfiFromFileResult = fail()

    override fun resolveDownload(reference: String): String? = fail()

    override fun vacuum(): Unit = fail()

    override fun getStatus(reference: String): FfiAttachmentStatus? = fail()

    override fun inspect(): String = fail()

    override fun shutdown(): Unit = fail()
}

private val CONFIG =
    KizunaSyncClientConfig(clientId = KSYNC_TEST_CLIENT_ID, tables = mapOf("items" to KizunaSyncTableConfig()))

/** Every public suspend function of the client but `dispose`, which never fails. */
private val CALLS: Map<String, suspend (KizunaSyncClient) -> Any?> =
    mapOf(
        "create" to { it.create(CONFIG) },
        "apply" to { it.apply("items", "pk", KizunaSyncOp.Insert) },
        "applyWhere" to { it.applyWhere("items", KizunaSyncOp.Update, JSONArray()) },
        "query" to { it.query("items") },
        "sync" to { it.sync() },
        "pullOnce" to { it.pullOnce() },
        "pushOnce" to { it.pushOnce() },
        "outboxDepth" to { it.outboxDepth() },
        "setAccessToken" to { it.setAccessToken("token") },
        "setBucket" to { it.setBucket(mapOf("user_id" to "u1")) },
        "rejections" to { it.rejections() },
        "dismissRejection" to { it.dismissRejection("m1") },
        "overwrites" to { it.overwrites() },
        "dismissOverwrite" to { it.dismissOverwrite(1) },
        "attachmentRetry" to { it.attachmentRetry("reference") },
        "attachmentCancel" to { it.attachmentCancel("reference") },
        "attachmentRemove" to { it.attachmentRemove("reference") },
        "reset" to { it.reset() },
        "checkpoint" to { it.checkpoint() },
        "seedCheckpoint" to { it.seedCheckpoint("1") },
        "on" to { it.on {} },
        "fromFile" to { it.fromFile("items", "image", "pk", "/nowhere") },
        "resolveDownload" to { it.resolveDownload("reference") },
        "vacuum" to { it.vacuum() },
        "getStatus" to { it.getStatus("reference") },
        "watch" to { it.watch("reference") {} },
        "inspect" to { it.inspect() },
        "inspector" to { it.inspector() },
    )

private fun assertCarries(case: String, code: String, detail: String, error: KizunaSyncError.Engine) {
    assertEquals(code, error.code, case)
    assertEquals(detail, error.detail, case)
    assertEquals("$code: $detail", error.message, case)
}

private fun assertTablesComplete() {
    val faked = FailureEngine::class.java.declaredMethods.map { it.name }.toSet()
    val used =
        KizunaSyncEngineInterface::class.java.declaredMethods
            .map { it.name }
            .filterNot { '$' in it || it.substringBefore('-') in ENGINE_METHODS_THE_CLIENT_NEVER_CALLS }
    assertEquals(emptyList(), used.filterNot { it in faked }, "engine methods the fake leaves to the real engine")

    val suspending =
        KizunaSyncClient::class.java.declaredMethods
            .filter { Modifier.isPublic(it.modifiers) && '$' !in it.name }
            .filter { it.parameterTypes.lastOrNull() == Continuation::class.java }
            .map { it.name.substringBefore('-') }
    assertEquals(suspending.toSet(), CALLS.keys + "dispose", "the client's suspend functions")
}

/** The codes and texts `KizunaSyncError` lists for the checks the client makes itself. */
private suspend fun assertHostChecksRefuseBeforeTheEngine() {
    val engine = FailureEngine("STORE", "reached the engine", AtomicInteger())
    val client = KizunaSyncClient(engine)
    for ((table, pk) in listOf("" to "", "" to "pk", "items" to "")) {
        val case = "apply(\"$table\", \"$pk\")"
        val error = assertFailsWith<KizunaSyncError.Engine>(case) { client.apply(table, pk, KizunaSyncOp.Insert) }
        assertCarries(case, "LOCAL_UNSUPPORTED", "apply requires table and pk", error)
    }

    val attached = mapOf("image" to KizunaSyncAttachmentSpec("media", "user_id"))
    val unrooted = CONFIG.copy(tables = mapOf("items" to KizunaSyncTableConfig(attachments = attached)))
    assertCarries(
        "attachments without a root",
        "ATTACHMENT_PORTS_MISSING",
        "a table declares attachments but attachmentRoot is unset",
        assertFailsWith<KizunaSyncError.Engine> { client.create(unrooted) },
    )
    for (clientId in listOf("local-dev", "")) {
        val case = "clientId \"$clientId\""
        val error =
            assertFailsWith<KizunaSyncError.Engine>(case) { client.create(CONFIG.copy(clientId = clientId)) }
        assertCarries(case, "CONFIG_INVALID", "clientId must be a uuid, got \"$clientId\"", error)
    }
    assertEquals(0, engine.calls.get(), "a host check reached the engine")

    val complete = assertFailsWith<KizunaSyncError.Engine> { client.apply("items", "pk", KizunaSyncOp.Insert) }
    assertCarries("apply with a table and a pk", "STORE", "reached the engine", complete)
}

private suspend fun assertFromRefusesExactlyTheUndeclaredNames() {
    val configs =
        mapOf(
            "none" to emptyList(),
            "items" to listOf("items"),
            "seats" to listOf("seats"),
            "items, seats" to listOf("items", "seats"),
        )
    val names = listOf("items", "seats", "Items", "items ", "", "ghosts")

    fun assertUnknown(client: KizunaSyncClient, name: String, configured: String) {
        val case = "from(\"$name\") with $configured configured"
        val error = assertFailsWith<KizunaSyncError.Engine>(case) { client.from(name) }
        assertEquals("UNKNOWN_TABLE", error.code, case)
        assertTrue(error.detail.contains("(configured: $configured)"), "$case: ${error.detail}")
    }

    for ((configured, declared) in configs) {
        val client = KizunaSyncClient(FailureEngine("STORE", "shutdown refused", AtomicInteger(), opens = true))
        client.create(CONFIG.copy(tables = declared.associateWith { KizunaSyncTableConfig() }))
        for (name in names) {
            if (name in declared) {
                client.from(name)
            } else {
                assertUnknown(client, name, configured)
            }
        }
        client.dispose()
        names.forEach { assertUnknown(client, it, "none") }
    }
}

private suspend fun assertReleasingNeverRaises(failures: List<Throwable>) {
    val uncaught = CopyOnWriteArrayList<Throwable>()
    val previous = Thread.getDefaultUncaughtExceptionHandler()
    Thread.setDefaultUncaughtExceptionHandler { _, failure -> uncaught.add(failure) }
    try {
        val engines =
            failures.map { FailureEngine("", "", AtomicInteger(), opens = true, releaseFailure = it) }
        for (engine in engines) {
            val client = KizunaSyncClient(engine)
            val unsubscribe = client.on {}
            val unwatch = client.watch("reference") {}
            unsubscribe()
            unwatch()
        }
        val deadline = System.nanoTime() + 10_000_000_000L
        while (engines.sumOf { it.releases.get() } < engines.size * 2 && System.nanoTime() < deadline) {
            Thread.sleep(5)
        }
        assertEquals(engines.size * 2, engines.sumOf { it.releases.get() }, "a release never reached the engine")
        // A release that raises does so just after the fake has counted it.
        Thread.sleep(100)
        assertEquals(emptyList(), uncaught.toList())
    } finally {
        Thread.setDefaultUncaughtExceptionHandler(previous)
    }
}

class KizunaSyncClientFailurePropertyTest {
    /** `runBlocking`, not `runTest`: a test scope would collect the uncaught exception this looks for. */
    @Test
    fun everyFailureOfEveryCallReachesTheAppAsOneErrorType() = runBlocking {
        assertTablesComplete()
        val catalog = JSONArray(protocolText("spec/engine-errors.json"))
        val codes = (0 until catalog.length()).map { catalog.getJSONObject(it).getString("code") } + "NOT_IN_THE_CATALOG"
        val messages = listOf("plain", "with: colon", "first line\nsecond line", "絆 café ✓", "")
        val failures = codes.flatMap { code -> messages.map { code to it } }

        val turns = AtomicInteger()
        for ((code, msg) in failures) {
            val client = KizunaSyncClient(FailureEngine(code, msg, turns))
            for ((name, call) in CALLS) {
                val case = "$name failing with $code \"$msg\""
                assertCarries(case, code, msg, assertFailsWith<KizunaSyncError.Engine>(case) { call(client) })
            }
            client.dispose()
        }

        assertHostChecksRefuseBeforeTheEngine()
        assertFromRefusesExactlyTheUndeclaredNames()
        assertReleasingNeverRaises(
            failures.map { (code, msg) -> KizunaSyncFfiException.Engine(code, msg) } + IllegalStateException("bridge gone"),
        )
    }
}
