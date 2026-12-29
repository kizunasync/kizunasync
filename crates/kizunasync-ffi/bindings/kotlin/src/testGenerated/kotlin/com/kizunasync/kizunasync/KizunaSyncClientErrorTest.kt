package com.kizunasync.kizunasync

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlinx.coroutines.test.runTest
import org.json.JSONObject
import uniffi.kizunasync_ffi.KizunaSyncEngine
import uniffi.kizunasync_ffi.KizunaSyncFfiException
import uniffi.kizunasync_ffi.NoHandle

/**
 * Answers `inspect()` with a JSON array, so the client's decode refuses the
 * payload instead of the engine refusing the call.
 */
private class NonObjectInspectEngine : KizunaSyncEngine(NoHandle) {
    override fun inspect(): String = "[1, 2]"
}

/**
 * Raises one engine failure without a Rust engine behind it, so the mapping is
 * tested rather than the engine's own verdict.
 */
private class FailingEngine(
    private val code: String,
    private val msg: String,
) : KizunaSyncEngine(NoHandle) {
    override fun queryTable(table: String, planJson: String): String =
        throw KizunaSyncFfiException.Engine(code, msg)

    override fun sync(): Unit = throw KizunaSyncFfiException.Engine(code, msg)

    override fun call(method: String, paramsJson: String): String =
        JSONObject().put("ok", false).put("error", JSONObject().put("code", code).put("message", msg)).toString()
}

/**
 * The code every failure carries, engine and host alike. The two host
 * conditions the type documents as Swift-only have no Kotlin site to test:
 * `JSONObject.toString` cannot emit bytes outside UTF-8.
 */
class KizunaSyncClientErrorTest {
    @Test
    fun everyEngineFailureKeepsItsCodeAndItsTextApart() = runTest {
        val codes = listOf("STORE", "CONFIG_INVALID", "UNKNOWN_OP", "REMOTE", "NOT_IN_THE_CATALOG")
        val messages = listOf("", "no such table", "a: b", "UNKNOWN_TABLE: x", "first line\nsecond line", "絆 café ✓")
        val failures =
            codes.flatMap { code -> messages.map { code to it } } +
                listOf("UNKNOWN_TABLE" to "no such table", "ENGINE_UNAVAILABLE" to "not created")
        for ((code, msg) in failures) {
            val client = KizunaSyncClient(FailingEngine(code, msg))
            val sites =
                listOf<Pair<String, suspend () -> Any?>>(
                    "query" to { client.query("todos") },
                    "sync" to { client.sync() },
                    "overwrites" to { client.overwrites() },
                )
            for ((site, call) in sites) {
                val case = "$site throwing $code with \"$msg\""
                val error = assertFailsWith<KizunaSyncError.Engine>(case) { call() }
                // An envelope with no text is described by the method it answered.
                val detail = if (site == "overwrites" && msg.isEmpty()) "overwrites failed" else msg
                assertEquals(code, error.code, case)
                assertEquals(detail, error.detail, case)
                assertEquals("$code: $detail", error.message, case)
            }
        }
    }

    @Test
    fun anUndecodableInspectPayloadIsEngineUnavailable() = runTest {
        val client = KizunaSyncClient(NonObjectInspectEngine())
        val error = assertFailsWith<KizunaSyncError.Engine> { client.inspect() }
        assertEquals("ENGINE_UNAVAILABLE", error.code)
        assertEquals("ENGINE_UNAVAILABLE: inspect: expected an object", error.message)
    }
}
