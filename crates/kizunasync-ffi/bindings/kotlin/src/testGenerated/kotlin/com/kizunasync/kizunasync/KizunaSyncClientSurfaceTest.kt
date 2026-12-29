package com.kizunasync.kizunasync

import java.io.File
import java.nio.file.Files
import java.nio.file.Path
import java.util.Base64
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong
import java.util.logging.Level
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotEquals
import kotlin.test.assertNotNull
import kotlin.test.assertSame
import kotlin.test.assertTrue
import kotlinx.coroutines.test.runTest
import org.json.JSONArray
import org.json.JSONObject
import uniffi.kizunasync_ffi.AttachmentListener
import uniffi.kizunasync_ffi.EventObserver
import uniffi.kizunasync_ffi.FfiEngineEvent
import uniffi.kizunasync_ffi.KizunaSyncEngine
import uniffi.kizunasync_ffi.KizunaSyncFfiException
import uniffi.kizunasync_ffi.NoHandle

private val LOWERCASE_UUID = Regex("[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}")

/** Hands out one subscription, keeps its observer, and counts its release, without a Rust engine behind it. */
private class SubscriptionEngine : KizunaSyncEngine(NoHandle) {
    val released = CountDownLatch(1)

    @Volatile
    var observer: EventObserver? = null

    override fun create(configJson: String) {}

    override fun shutdown() {}

    override fun subscribe(observer: EventObserver): ULong {
        this.observer = observer
        return 7uL
    }

    override fun unsubscribe(subscriptionId: ULong) {
        if (subscriptionId == 7uL) {
            released.countDown()
        }
    }
}

private enum class ReleaseCall { Answers, Blocks, Throws }

/** Hands out a new id per subscription and watch, and records every release with the thread that ran it. */
private class ReleaseEngine(private val behaviour: ReleaseCall, expected: Int) : KizunaSyncEngine(NoHandle) {
    val gate = CountDownLatch(if (behaviour == ReleaseCall.Blocks) 1 else 0)
    val released = CountDownLatch(expected)
    val handedOut = CopyOnWriteArrayList<Pair<String, ULong>>()
    val releases = CopyOnWriteArrayList<Pair<String, ULong>>()
    val releaseThreads = CopyOnWriteArrayList<Thread>()
    private val ids = AtomicLong(100)

    private fun handOut(kind: String): ULong {
        val id = ids.incrementAndGet().toULong()
        handedOut.add(kind to id)
        return id
    }

    private fun release(kind: String, id: ULong) {
        releaseThreads.add(Thread.currentThread())
        gate.await(10, TimeUnit.SECONDS)
        releases.add(kind to id)
        released.countDown()
        if (behaviour == ReleaseCall.Throws) {
            throw KizunaSyncFfiException.Engine("STORE", "release refused")
        }
    }

    override fun subscribe(observer: EventObserver): ULong = handOut("on")

    override fun watch(reference: String, listener: AttachmentListener): ULong = handOut("watch")

    override fun unsubscribe(subscriptionId: ULong) = release("on", subscriptionId)

    override fun unwatch(watchId: ULong) = release("watch", watchId)
}

/** An unsigned JWT naming [subject]: the engine reads the claim, and only the server verifies it. */
private fun testToken(subject: String): String {
    val encoder = Base64.getUrlEncoder().withoutPadding()
    val header = encoder.encodeToString("""{"alg":"none"}""".toByteArray())
    val payload = encoder.encodeToString(JSONObject().put("sub", subject).toString().toByteArray())
    return "$header.$payload.unsigned"
}

/** A file of `packages/protocol`: packaged on a device's class path, read from the repository on a host. */
internal fun protocolText(path: String): String {
    val name = path.substringAfterLast('/')
    val packaged = KizunaSyncClientSurfaceTest::class.java.classLoader?.getResourceAsStream(name)
    return packaged?.bufferedReader()?.use { it.readText() } ?: File("packages/protocol/$path").readText()
}

class KizunaSyncClientSurfaceTest {
    private suspend fun client(dir: Path): KizunaSyncClient {
        val client = KizunaSyncClient()
        client.create(
            KizunaSyncClientConfig(
                clientId = KSYNC_TEST_CLIENT_ID,
                tables = mapOf("items" to KizunaSyncTableConfig(bucket = KizunaSyncBucket.ByColumn("user_id"))),
                databasePath = dir.resolve("kizunasync.sqlite").toString(),
                remote = KSYNC_TEST_REMOTE,
            ),
        )
        client.setBucket(mapOf("user_id" to "u1"))
        return client
    }

    @Test
    fun inspectFromAndDispose() = runTest {
        val client = client(Files.createTempDirectory("kizunasync-surface-"))
        client.from("items").insert(mapOf("title" to "one", "user_id" to "u1", "id" to "p1"))
        val rows = client.from("items").select().eq("id", "p1").execute()
        assertTrue(rows is JSONArray)
        val snapshot = client.inspect()
        assertEquals(1, snapshot.getInt("depth"))
        assertEquals("0", snapshot.getString("cursor"))
        client.dispose()
        assertFailsWith<KizunaSyncError.Engine> { client.outboxDepth() }
    }

    @Test
    fun writeBuilderTargetsEveryOperator() = runTest {
        val client = client(Files.createTempDirectory("kizunasync-surface-"))
        val table = client.from("items")
        table.insert(mapOf("id" to "p1", "title" to "alpha", "user_id" to "u1", "rank" to 1, "done" to false))
        table.insert(mapOf("id" to "p2", "title" to "beta", "user_id" to "u1", "rank" to 2, "done" to false))
        table.insert(mapOf("id" to "p3", "title" to "gamma", "user_id" to "u1", "rank" to 3, "done" to true))
        val assign = mapOf("title" to "x")

        assertEquals(listOf("p2"), table.update(assign).eq("rank", 2).execute().sorted())
        assertEquals(listOf("p1", "p3"), table.update(assign).neq("rank", 2).execute().sorted())
        assertEquals(listOf("p3"), table.update(assign).gt("rank", 2).execute().sorted())
        assertEquals(listOf("p2", "p3"), table.update(assign).gte("rank", 2).execute().sorted())
        assertEquals(listOf("p1"), table.update(assign).lt("rank", 2).execute().sorted())
        assertEquals(listOf("p1", "p2"), table.update(assign).lte("rank", 2).execute().sorted())
        assertEquals(listOf("p1"), table.update(assign).like("id", "p1").execute().sorted())
        assertEquals(listOf("p1"), table.update(assign).ilike("id", "P1").execute().sorted())
        assertEquals(listOf("p3"), table.update(assign).isValue("done", true).execute().sorted())
        assertEquals(
            listOf("p1", "p3"),
            table.update(assign).inValues("id", listOf("p1", "p3")).execute().sorted(),
        )
        assertEquals(listOf("p2"), table.update(assign).contains("id", "p2").execute().sorted())
        assertEquals(listOf("p2"), table.update(assign).containedBy("id", "p2").execute().sorted())
        assertEquals(
            listOf("p1", "p2"),
            table.update(assign)
                .or(KizunaSyncQuery.eq("id", "p1"), KizunaSyncQuery.eq("id", "p2"))
                .execute()
                .sorted(),
        )
        assertEquals(
            listOf("p1"),
            table.update(assign)
                .and(KizunaSyncQuery.eq("id", "p1"), KizunaSyncQuery.eq("done", false))
                .execute()
                .sorted(),
        )
        assertEquals(
            listOf("p2", "p3"),
            table.update(assign).not(KizunaSyncQuery.eq("id", "p1")).execute().sorted(),
        )
        assertEquals(listOf("p3"), table.delete().eq("id", "p3").execute())
        client.dispose()
    }

    @Test
    fun anUnfilteredWriteIsLocalUnsupported() = runTest {
        val client = client(Files.createTempDirectory("kizunasync-surface-"))
        val table = client.from("items")
        table.insert(mapOf("id" to "p1", "title" to "alpha", "user_id" to "u1"))
        val error = assertFailsWith<KizunaSyncError.Engine> { table.update(mapOf("title" to "x")).execute() }
        assertEquals("LOCAL_UNSUPPORTED", error.code)
        client.dispose()
    }

    @Test
    fun cardinalityMissesAreLocalConstraint() = runTest {
        val client = client(Files.createTempDirectory("kizunasync-surface-"))
        val table = client.from("items")
        table.insert(mapOf("id" to "p1", "title" to "alpha", "user_id" to "u1"))
        table.insert(mapOf("id" to "p2", "title" to "alpha", "user_id" to "u1"))
        assertEquals(
            "LOCAL_CONSTRAINT",
            assertFailsWith<KizunaSyncError.Engine> {
                table.select().eq("title", "absent").single()
            }.code,
        )
        assertEquals(
            "LOCAL_CONSTRAINT",
            assertFailsWith<KizunaSyncError.Engine> {
                table.select().eq("title", "alpha").maybeSingle()
            }.code,
        )
        client.dispose()
    }

    @Test
    fun rangeSkipsThenCapsTheSortedRows() = runTest {
        val client = client(Files.createTempDirectory("kizunasync-surface-"))
        val table = client.from("items")
        for (rank in listOf(4, 2, 5, 1, 3)) {
            table.insert(mapOf("id" to "p$rank", "title" to "t$rank", "user_id" to "u1", "rank" to rank))
        }
        fun ids(rows: Any): List<String> {
            val array = rows as JSONArray
            return (0 until array.length()).map { array.getJSONObject(it).getString("id") }
        }

        assertEquals(listOf("p2", "p3"), ids(table.select().order("rank").range(1, 2).execute()))
        assertEquals(
            emptyList<String>(),
            ids(table.select().order("rank").range(3, 2).execute()),
            "a to one below from keeps no row",
        )
        assertEquals(emptyList<String>(), ids(table.select().order("rank").range(9, 12).execute()))
        assertEquals(
            listOf("p2"),
            ids(table.select().order("rank").range(1, 3).limit(1).execute()),
            "a later limit replaces only the row count",
        )
        assertEquals(
            listOf("p4", "p5"),
            ids(table.select().order("rank").limit(1).range(3, 4).execute()),
            "a later range replaces the offset and the row count",
        )

        val second = table.select().order("rank").range(1, 1).single() as JSONObject
        assertEquals("p2", second.getString("id"))
        assertEquals(JSONObject.NULL, table.select().order("rank").range(5, 9).maybeSingle())
        client.dispose()
    }

    @Test
    fun anInvalidRangeIsLocalUnsupportedWhenTheReadRuns() = runTest {
        val client = client(Files.createTempDirectory("kizunasync-surface-"))
        val table = client.from("items")
        table.insert(mapOf("id" to "p1", "title" to "alpha", "user_id" to "u1"))
        for ((from, to) in listOf(-1 to 2, 0 to -1, 5 to 3)) {
            val error = assertFailsWith<KizunaSyncError.Engine> { table.select().range(from, to).execute() }
            assertEquals("LOCAL_UNSUPPORTED", error.code)
            assertTrue(error.detail.contains("range($from, $to)"), error.message)
        }
        val sticky =
            assertFailsWith<KizunaSyncError.Engine> {
                table.select().range(-1, 2).range(0, 0).single()
            }
        assertEquals("LOCAL_UNSUPPORTED", sticky.code, "an earlier invalid range still refuses the read")
        client.dispose()
    }

    @Test
    fun anEmbedProjectionIsLocalUnsupported() = runTest {
        val client = client(Files.createTempDirectory("kizunasync-surface-"))
        val table = client.from("items")
        table.insert(mapOf("id" to "p1", "title" to "alpha", "user_id" to "u1"))
        val error = assertFailsWith<KizunaSyncError.Engine> { table.select("title, author(name)").execute() }
        assertEquals("LOCAL_UNSUPPORTED", error.code)
        client.dispose()
    }

    @Test
    fun anEmptyProjectionSegmentIsDropped() = runTest {
        val client = client(Files.createTempDirectory("kizunasync-surface-"))
        val table = client.from("items")
        table.insert(mapOf("id" to "p1", "title" to "alpha", "user_id" to "u1"))
        val rows = table.select("title,,user_id").execute() as JSONArray
        assertEquals(1, rows.length())
        assertEquals(setOf("title", "user_id"), rows.getJSONObject(0).keys().asSequence().toSet())
        client.dispose()
    }

    private suspend fun memoryClient(key: List<String>): KizunaSyncClient {
        val client = KizunaSyncClient()
        client.create(
            KizunaSyncClientConfig(
                clientId = KSYNC_TEST_CLIENT_ID,
                tables = mapOf("items" to KizunaSyncTableConfig(key = key)),
                remote = KSYNC_TEST_REMOTE,
            ),
        )
        return client
    }

    private suspend fun queuedMutations(client: KizunaSyncClient): List<JSONObject> {
        val queued = client.inspect().getJSONArray("queued")
        return (0 until queued.length()).map { queued.getJSONObject(it) }
    }

    /** Inserts [row] on a table keyed by [key], then reads it back through a filter on every key column. */
    private suspend fun assertStoredUnder(case: String, key: List<String>, row: Map<String, Any>, pk: String) {
        val client = memoryClient(key)
        val table = client.from("items")
        table.insert(row)
        assertEquals(pk, queuedMutations(client).single().getString("pk"), case)

        val read = table.select()
        key.forEach { column -> read.eq(column, row.getValue(column)) }
        val stored = (read.execute() as JSONArray).also { assertEquals(1, it.length(), case) }.getJSONObject(0)
        assertEquals(row.keys, stored.keys().asSequence().toSet(), case)
        row.forEach { (column, value) -> assertEquals(value, stored.get(column), "$case: $column") }
        client.dispose()
    }

    @Test
    fun everyInsertIsKeyedByItsOwnColumns() = runTest {
        val vectors = JSONObject(protocolText("vectors/row-key-vectors.json")).getJSONArray("vectors")
        assertTrue(vectors.length() >= 12, "the vector file lost cases")
        for (index in 0 until vectors.length()) {
            val vector = vectors.getJSONObject(index)
            val columns = vector.getJSONArray("key_columns")
            val row = vector.getJSONObject("row")
            assertStoredUnder(
                case = vector.getString("name"),
                key = (0 until columns.length()).map { columns.getString(it) },
                row = row.keys().asSequence().associateWith { row.get(it) },
                pk = vector.getString("pk"),
            )
        }
        val edges =
            listOf<Pair<Any, String>>(
                0 to "0",
                -1 to "-1",
                Long.MIN_VALUE to "-9223372036854775808",
                Long.MAX_VALUE to "9223372036854775807",
            )
        for ((id, pk) in edges) {
            assertStoredUnder(case = "the id $pk", key = listOf("id"), row = mapOf("id" to id), pk = pk)
        }

        for (refused in listOf(null, "", 1.5, true, listOf("a"), mapOf("a" to 1))) {
            val client = memoryClient(listOf("id"))
            val error =
                assertFailsWith<KizunaSyncError.Engine>("id = $refused") {
                    client.from("items").insert(mapOf("id" to refused, "title" to "alpha"))
                }
            assertEquals("LOCAL_CONSTRAINT", error.code, "id = $refused")
            assertEquals(0, client.outboxDepth(), "id = $refused reached the outbox")
            client.dispose()
        }

        val minting = memoryClient(listOf("id"))
        minting.from("items").insert(mapOf("title" to "alpha"))
        minting.from("items").insert(emptyMap())
        val minted = queuedMutations(minting).map { it.getString("pk") }
        assertEquals(2, minted.toSet().size, "each insert mints its own id")
        minted.forEach { assertTrue(LOWERCASE_UUID.matches(it), "a minted key is a lowercase uuid, got $it") }
        val readBack = minting.from("items").select().execute() as JSONArray
        assertEquals(minted.toSet(), (0 until readBack.length()).map { readBack.getJSONObject(it).getString("id") }.toSet())
        minting.dispose()

        val uppercase = "5F0C1C2E-8F3A-4B6D-9C1E-2A7B3C4D5E6F"
        val lowercase = "5f0c1c2e-8f3a-4b6d-9c1e-2a7b3c4d5e6f"
        val client = memoryClient(listOf("id"))
        client.from("items").insert(mapOf("id" to uppercase))
        val queued = queuedMutations(client).single()
        assertEquals(lowercase, queued.getString("pk"))
        assertEquals(lowercase, queued.getJSONObject("columns").getString("id"))
        val rows = client.from("items").select().eq("id", uppercase).execute() as JSONArray
        assertEquals(lowercase, rows.getJSONObject(0).getString("id"), "the filter on the key matches in any case")
        client.dispose()
    }

    private suspend fun keyedClient(tables: Map<String, KizunaSyncTableConfig>): KizunaSyncClient {
        val client = KizunaSyncClient()
        client.create(
            KizunaSyncClientConfig(
                clientId = KSYNC_TEST_CLIENT_ID,
                tables = tables,
                databasePath = Files.createTempDirectory("kizunasync-surface-").resolve("kizunasync.sqlite").toString(),
                remote = KSYNC_TEST_REMOTE,
            ),
        )
        return client
    }

    @Test
    fun anInsertMissingAKeyColumnIsRefusedNamingIt() = runTest {
        val client = keyedClient(mapOf("seats" to KizunaSyncTableConfig(key = listOf("hall", "seat"))))
        val error =
            assertFailsWith<KizunaSyncError.Engine> {
                client.from("seats").insert(mapOf("hall" to 1, "holder" to "ada"))
            }
        assertEquals("LOCAL_CONSTRAINT", error.code)
        assertTrue(error.message.orEmpty().contains("\"seat\""), "the refusal names the column, got ${error.message}")
        assertEquals(0, client.outboxDepth())
        client.dispose()
    }

    @Test
    fun anUnsubscribeAfterDisposeAndCreateReachesTheEngine() = runTest {
        val engine = SubscriptionEngine()
        val client = KizunaSyncClient(engine)
        val config =
            KizunaSyncClientConfig(clientId = KSYNC_TEST_CLIENT_ID, tables = mapOf("items" to KizunaSyncTableConfig()))
        client.create(config)
        client.dispose()
        client.create(config)
        val unsubscribe = client.on {}
        unsubscribe()
        assertTrue(
            engine.released.await(5, TimeUnit.SECONDS),
            "the unsubscribe issued after a re-create never reached the engine",
        )
    }

    @Test
    fun aReleaseClosureNeverWaitsForTheEngine() = runTest {
        val engines = mutableListOf<Pair<String, ReleaseEngine>>()
        for (closure in listOf("on", "watch")) {
            for (behaviour in ReleaseCall.entries) {
                for (count in listOf(1, 3)) {
                    val case = "$count $closure closures, the engine $behaviour"
                    val engine = ReleaseEngine(behaviour, count)
                    engines.add(case to engine)
                    val client = KizunaSyncClient(engine)
                    val releases =
                        List(count) {
                            if (closure == "on") client.on {} else client.watch("reference") {}
                        }
                    val thrown = CopyOnWriteArrayList<Throwable>()
                    val callers = releases.map { release -> Thread { runCatching(release).onFailure(thrown::add) } }
                    try {
                        callers.forEach { it.isDaemon = true }
                        callers.forEach { it.start() }
                        callers.forEach {
                            it.join(2_000)
                            assertFalse(it.isAlive, "$case: the closure waited for the engine")
                        }
                    } finally {
                        engine.gate.countDown()
                    }
                    assertEquals(emptyList<Throwable>(), thrown.toList(), case)
                    assertTrue(engine.released.await(10, TimeUnit.SECONDS), "$case: a release never ran")
                    assertTrue(engine.releaseThreads.none { it in callers }, "$case: released on the calling thread")
                }
            }
        }
        Thread.sleep(100)
        for ((case, engine) in engines) {
            assertEquals(engine.handedOut.sortedBy { it.second }, engine.releases.sortedBy { it.second }, case)
        }
    }

    @Test
    fun aThrowingEventHandlerIsCaughtAndLogged() = runTest {
        val engine = SubscriptionEngine()
        val client = KizunaSyncClient(engine)
        client.create(
            KizunaSyncClientConfig(clientId = KSYNC_TEST_CLIENT_ID, tables = mapOf("items" to KizunaSyncTableConfig())),
        )
        val failure = IllegalStateException("handler bug")
        client.on { throw failure }
        val observer = assertNotNull(engine.observer, "the client never subscribed")

        capturingClientLog { capture ->
            observer.onEvent(FfiEngineEvent.LocalChanged(listOf("items")))
            val record = capture.records.single()
            assertEquals(Level.WARNING, record.level)
            assertSame(failure, record.thrown)
        }
    }

    @Test
    fun aWriteThroughTheClientDeliversTheChangeEventWithItsTable() = runTest {
        val client = client(Files.createTempDirectory("kizunasync-surface-"))
        val delivered = CompletableFuture<List<String>?>()
        val unsubscribe =
            client.on { event ->
                if (event is FfiEngineEvent.LocalChanged) {
                    delivered.complete(event.tables)
                }
            }
        client.from("items").insert(mapOf("title" to "alpha", "user_id" to "u1"))
        assertEquals(listOf("items"), delivered.get(5, TimeUnit.SECONDS))
        unsubscribe()
        client.dispose()
    }

    @Test
    fun aPullOnlyTableRefusesALocalWrite() = runTest {
        val dir = Files.createTempDirectory("kizunasync-surface-")
        val client = KizunaSyncClient()
        client.create(
            KizunaSyncClientConfig(
                clientId = KSYNC_TEST_CLIENT_ID,
                tables =
                    mapOf(
                        "items" to
                            KizunaSyncTableConfig(
                                bucket = KizunaSyncBucket.ByColumn("user_id"),
                                syncMode = KizunaSyncSyncMode.PullOnly,
                            ),
                    ),
                databasePath = dir.resolve("kizunasync.sqlite").toString(),
                remote = KSYNC_TEST_REMOTE,
            ),
        )
        val error =
            assertFailsWith<KizunaSyncError.Engine> {
                client.from("items").insert(mapOf("title" to "alpha", "user_id" to "u1"))
            }
        assertEquals("LOCAL_UNSUPPORTED", error.code)
        assertEquals(0, client.outboxDepth(), "the refused write never reached the outbox")
        client.dispose()
    }

    @Test
    fun anOwnerBucketTakesTheSessionUser() = runTest {
        val dir = Files.createTempDirectory("kizunasync-surface-")
        val client = KizunaSyncClient()
        client.create(
            KizunaSyncClientConfig(
                clientId = KSYNC_TEST_CLIENT_ID,
                tables = mapOf("items" to KizunaSyncTableConfig(bucket = KizunaSyncBucket.ByOwner("user_id"))),
                databasePath = dir.resolve("kizunasync.sqlite").toString(),
                remote = KSYNC_TEST_REMOTE,
            ),
        )
        client.setAccessToken(testToken(subject = KSYNC_TEST_OWNER))
        client.from("items").insert(mapOf("id" to KSYNC_TEST_ROW_ID, "title" to "works on a plane"))

        val rows = client.from("items").select().eq("id", KSYNC_TEST_ROW_ID).execute() as JSONArray
        assertEquals(KSYNC_TEST_OWNER, rows.getJSONObject(0).opt("user_id"), "the local row carries the session user")
        val queued = client.inspect().getJSONArray("queued")
        assertEquals(
            KSYNC_TEST_OWNER,
            queued.getJSONObject(0).getJSONObject("columns").opt("user_id"),
            "the queued insert carries the session user",
        )

        try {
            client.pullOnce()
        } catch (error: KizunaSyncError.Engine) {
            assertNotEquals("BUCKET_UNSET", error.code, "an owner bucket needs no setBucket")
        }
        client.dispose()
    }
}
