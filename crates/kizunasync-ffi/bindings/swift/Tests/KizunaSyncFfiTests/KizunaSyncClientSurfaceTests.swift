import Foundation
import KizunaSync
import XCTest

#if canImport(KizunaSyncFfi)

final class KizunaSyncClientSurfaceTests: XCTestCase {
  func testInspectFromAndDispose() async throws {
    let sandbox = try Sandbox()
    defer { sandbox.remove() }
    let client = try await sandbox.client()
    try await client.from("items").insert(["title": "one", "user_id": "u1", "id": "p1"])
    let rows = try await client.from("items").select().eq("id", "p1").execute()
    XCTAssertTrue(rows is [[String: Any]] || rows is [Any])
    let snapshot = try await client.inspect()
    XCTAssertEqual(snapshot["depth"] as? Int, 1)
    XCTAssertEqual(snapshot["cursor"] as? String, "0")
    await client.dispose()
    do {
      _ = try await client.outboxDepth()
      XCTFail("dispose must close the engine")
    } catch {
      XCTAssertNotNil((error as? KizunaSyncError)?.code)
    }
  }

  func testAWriteThroughTheClientDeliversTheChangeEventWithItsTable() async throws {
    let sandbox = try Sandbox()
    defer { sandbox.remove() }
    let client = try await sandbox.client()
    let delivered = expectation(description: "the change event of the write")
    let unsubscribe = try await client.on { event in
      if case let .localChanged(tables) = event {
        XCTAssertEqual(tables, ["items"])
        delivered.fulfill()
      }
    }
    try await client.from("items").insert(["title": "one", "user_id": "u1", "id": "p1"])
    await fulfillment(of: [delivered], timeout: 5)
    unsubscribe()
    await client.dispose()
  }

  private func memoryClient(key: [String]) async throws -> KizunaSyncClient {
    let client = KizunaSyncClient()
    try await client.create(
      KizunaSyncClientConfig(
        clientId: kizunasyncTestClientId,
        tables: ["items": KizunaSyncTableConfig(key: key)],
        remote: kizunasyncTestRemote
      )
    )
    return client
  }

  private func queuedMutations(_ client: KizunaSyncClient) async throws -> [[String: Any]] {
    let snapshot = try await client.inspect()
    return try XCTUnwrap(snapshot["queued"] as? [[String: Any]])
  }

  /// Inserts `row` on a table keyed by `key`, then reads it back through a filter on every key column.
  private func assertStoredUnder(_ name: String, key: [String], row: [String: Any], pk: String) async throws {
    let client = try await memoryClient(key: key)
    let table = try client.from("items")
    try await table.insert(row)
    let queued = try await queuedMutations(client)
    XCTAssertEqual(queued.map { $0["pk"] as? String }, [pk], name)

    let read = table.select()
    for column in key {
      read.eq(column, try XCTUnwrap(row[column]))
    }
    let answer = try await read.execute()
    let rows = try XCTUnwrap(answer as? [[String: Any]])
    XCTAssertEqual(rows.count, 1, name)
    let stored = try XCTUnwrap(rows.first)
    XCTAssertEqual(stored.keys.sorted(), row.keys.sorted(), name)
    for (column, value) in row {
      XCTAssertEqual(typedValue(stored[column]), typedValue(value), "\(name): \(column)")
    }
    await client.dispose()
  }

  func testEveryInsertIsKeyedByItsOwnColumns() async throws {
    let vectors = try rowKeyVectors()
    XCTAssertGreaterThanOrEqual(vectors.count, 12, "the vector file lost cases")
    for vector in vectors {
      try await assertStoredUnder(
        try XCTUnwrap(vector["name"] as? String),
        key: try XCTUnwrap(vector["key_columns"] as? [String]),
        row: try XCTUnwrap(vector["row"] as? [String: Any]),
        pk: try XCTUnwrap(vector["pk"] as? String)
      )
    }
    let edges: [(id: Int, pk: String)] = [
      (0, "0"), (-1, "-1"), (Int.min, "-9223372036854775808"), (Int.max, "9223372036854775807"),
    ]
    for edge in edges {
      try await assertStoredUnder("the id \(edge.pk)", key: ["id"], row: ["id": edge.id], pk: edge.pk)
    }

    let refusals: [Any] = [NSNull(), "", 1.5, true, ["a"], ["a": 1]]
    for refused in refusals {
      let client = try await memoryClient(key: ["id"])
      do {
        try await client.from("items").insert(["id": refused, "title": "alpha"])
        XCTFail("id = \(refused) must be refused")
      } catch {
        XCTAssertEqual((error as? KizunaSyncError)?.code, "LOCAL_CONSTRAINT", "id = \(refused)")
      }
      let depth = try await client.outboxDepth()
      XCTAssertEqual(depth, 0, "id = \(refused) reached the outbox")
      await client.dispose()
    }

    let minting = try await memoryClient(key: ["id"])
    try await minting.from("items").insert(["title": "alpha"])
    try await minting.from("items").insert([:])
    let minted = try await queuedMutations(minting).compactMap { $0["pk"] as? String }
    XCTAssertEqual(Set(minted).count, 2, "each insert mints its own id")
    for pk in minted {
      XCTAssertNotNil(UUID(uuidString: pk), pk)
      XCTAssertEqual(pk, pk.lowercased(), "a minted key is a lowercase uuid")
    }
    let answer = try await minting.from("items").select().execute()
    let readBack = try XCTUnwrap(answer as? [[String: Any]])
    XCTAssertEqual(Set(readBack.compactMap { $0["id"] as? String }), Set(minted))
    await minting.dispose()

    let uppercase = "5F0C1C2E-8F3A-4B6D-9C1E-2A7B3C4D5E6F"
    let lowercase = "5f0c1c2e-8f3a-4b6d-9c1e-2a7b3c4d5e6f"
    let client = try await memoryClient(key: ["id"])
    try await client.from("items").insert(["id": uppercase])
    let queued = try await queuedMutations(client)
    XCTAssertEqual(queued.map { $0["pk"] as? String }, [lowercase])
    XCTAssertEqual((queued.first?["columns"] as? [String: Any])?["id"] as? String, lowercase)
    let rows = try await client.from("items").select().eq("id", uppercase).execute() as? [[String: Any]]
    XCTAssertEqual(rows?.first?["id"] as? String, lowercase, "the filter on the key matches in any case")
    await client.dispose()
  }

  func testAnInsertMissingAKeyColumnIsRefusedNamingIt() async throws {
    let sandbox = try Sandbox()
    defer { sandbox.remove() }
    let client = try await sandbox.client(declaring: ["seats": KizunaSyncTableConfig(key: ["hall", "seat"])])
    do {
      try await client.from("seats").insert(["hall": 1, "holder": "ada"])
      XCTFail("an insert without every key column must be refused")
    } catch {
      XCTAssertEqual((error as? KizunaSyncError)?.code, "LOCAL_CONSTRAINT")
      XCTAssertTrue(String(describing: error).contains("\"seat\""), "the refusal names the column, got \(error)")
    }
    let depth = try await client.outboxDepth()
    XCTAssertEqual(depth, 0)
  }

  func testFromRefusesATableTheConfigNeverDeclared() async throws {
    let sandbox = try Sandbox()
    defer { sandbox.remove() }
    let client = try await sandbox.client()
    XCTAssertThrowsError(try client.from("ghosts")) { error in
      XCTAssertEqual((error as? KizunaSyncError)?.code, "UNKNOWN_TABLE")
      XCTAssertTrue(
        String(describing: error).contains("configured: items"),
        "the refusal names the configured tables, got \(error)"
      )
    }
  }

  func testWriteBuilderTargetsEveryOperator() async throws {
    let sandbox = try Sandbox()
    defer { sandbox.remove() }
    let client = try await sandbox.client()
    let table = try client.from("items")
    try await table.insert(["id": "p1", "title": "alpha", "user_id": "u1", "rank": 1, "done": false])
    try await table.insert(["id": "p2", "title": "beta", "user_id": "u1", "rank": 2, "done": false])
    try await table.insert(["id": "p3", "title": "gamma", "user_id": "u1", "rank": 3, "done": true])

    func targeted(_ name: String, _ rows: [String], _ expected: [String]) {
      XCTAssertEqual(rows.sorted(), expected, "\(name) targeted the wrong rows")
    }
    let assign: [String: Any] = ["title": "x"]

    targeted("eq", try await table.update(assign).eq("rank", 2).execute(), ["p2"])
    targeted("neq", try await table.update(assign).neq("rank", 2).execute(), ["p1", "p3"])
    targeted("gt", try await table.update(assign).gt("rank", 2).execute(), ["p3"])
    targeted("gte", try await table.update(assign).gte("rank", 2).execute(), ["p2", "p3"])
    targeted("lt", try await table.update(assign).lt("rank", 2).execute(), ["p1"])
    targeted("lte", try await table.update(assign).lte("rank", 2).execute(), ["p1", "p2"])
    targeted("like", try await table.update(assign).like("id", "p1").execute(), ["p1"])
    targeted("ilike", try await table.update(assign).ilike("id", "P1").execute(), ["p1"])
    targeted("is", try await table.update(assign).`is`("done", true).execute(), ["p3"])
    targeted("in", try await table.update(assign).`in`("id", ["p1", "p3"]).execute(), ["p1", "p3"])
    targeted("contains", try await table.update(assign).contains("id", "p2").execute(), ["p2"])
    targeted(
      "containedBy",
      try await table.update(assign).containedBy("id", "p2").execute(),
      ["p2"]
    )
    targeted(
      "or",
      try await table.update(assign)
        .or([KizunaSyncQuery.eq("id", "p1"), KizunaSyncQuery.eq("id", "p2")]).execute(),
      ["p1", "p2"]
    )
    targeted(
      "and",
      try await table.update(assign)
        .and([KizunaSyncQuery.eq("id", "p1"), KizunaSyncQuery.eq("done", false)]).execute(),
      ["p1"]
    )
    targeted(
      "not",
      try await table.update(assign).not(KizunaSyncQuery.eq("id", "p1")).execute(),
      ["p2", "p3"]
    )

    let deleted = try await table.delete().eq("id", "p3").execute()
    XCTAssertEqual(deleted, ["p3"])
  }

  func testAnUnfilteredWriteIsLocalUnsupported() async throws {
    let sandbox = try Sandbox()
    defer { sandbox.remove() }
    let client = try await sandbox.client()
    let table = try client.from("items")
    try await table.insert(["id": "p1", "title": "alpha", "user_id": "u1"])
    do {
      _ = try await table.update(["title": "x"]).execute()
      XCTFail("an unfiltered write must be refused")
    } catch {
      XCTAssertEqual((error as? KizunaSyncError)?.code, "LOCAL_UNSUPPORTED")
    }
  }

  func testCardinalityMissesAreLocalConstraint() async throws {
    let sandbox = try Sandbox()
    defer { sandbox.remove() }
    let client = try await sandbox.client()
    let table = try client.from("items")
    try await table.insert(["id": "p1", "title": "alpha", "user_id": "u1"])
    try await table.insert(["id": "p2", "title": "alpha", "user_id": "u1"])
    do {
      _ = try await table.select().eq("title", "absent").single()
      XCTFail("single() over zero rows must be refused")
    } catch {
      XCTAssertEqual((error as? KizunaSyncError)?.code, "LOCAL_CONSTRAINT")
    }
    do {
      _ = try await table.select().eq("title", "alpha").maybeSingle()
      XCTFail("maybeSingle() over two rows must be refused")
    } catch {
      XCTAssertEqual((error as? KizunaSyncError)?.code, "LOCAL_CONSTRAINT")
    }
  }

  func testRangeSkipsThenCapsTheSortedRows() async throws {
    let sandbox = try Sandbox()
    defer { sandbox.remove() }
    let client = try await sandbox.client()
    let table = try client.from("items")
    for rank in [4, 2, 5, 1, 3] {
      try await table.insert(["id": "p\(rank)", "title": "t\(rank)", "user_id": "u1", "rank": rank])
    }
    func ids(_ rows: Any) -> [String] {
      (rows as? [[String: Any]] ?? []).compactMap { $0["id"] as? String }
    }

    let window = try await table.select().order("rank").range(from: 1, to: 2).execute()
    XCTAssertEqual(ids(window), ["p2", "p3"])
    let empty = try await table.select().order("rank").range(from: 3, to: 2).execute()
    XCTAssertEqual(ids(empty), [], "a to one below from keeps no row")
    let pastTheEnd = try await table.select().order("rank").range(from: 9, to: 12).execute()
    XCTAssertEqual(ids(pastTheEnd), [])
    let capped = try await table.select().order("rank").range(from: 1, to: 3).limit(1).execute()
    XCTAssertEqual(ids(capped), ["p2"], "a later limit replaces only the row count")
    let replaced = try await table.select().order("rank").limit(1).range(from: 3, to: 4).execute()
    XCTAssertEqual(ids(replaced), ["p4", "p5"], "a later range replaces the offset and the row count")

    let second = try await table.select().order("rank").range(from: 1, to: 1).single() as? [String: Any]
    XCTAssertEqual(second?["id"] as? String, "p2")
    let none = try await table.select().order("rank").range(from: 5, to: 9).maybeSingle()
    XCTAssertTrue(none is NSNull, "maybeSingle past the last row answers null, got \(none)")
    await client.dispose()
  }

  func testAnInvalidRangeIsLocalUnsupportedWhenTheReadRuns() async throws {
    let sandbox = try Sandbox()
    defer { sandbox.remove() }
    let client = try await sandbox.client()
    let table = try client.from("items")
    try await table.insert(["id": "p1", "title": "alpha", "user_id": "u1"])
    for (from, to) in [(-1, 2), (0, -1), (5, 3)] {
      do {
        _ = try await table.select().range(from: from, to: to).execute()
        XCTFail("range(\(from), \(to)) must be refused")
      } catch {
        XCTAssertEqual((error as? KizunaSyncError)?.code, "LOCAL_UNSUPPORTED")
        XCTAssertTrue(String(describing: error).contains("range(\(from), \(to))"), "\(error)")
      }
    }
    do {
      _ = try await table.select().range(from: -1, to: 2).range(from: 0, to: 0).single()
      XCTFail("an earlier invalid range still refuses the read")
    } catch {
      XCTAssertEqual((error as? KizunaSyncError)?.code, "LOCAL_UNSUPPORTED")
    }
    await client.dispose()
  }

  func testAnEmbedProjectionIsLocalUnsupported() async throws {
    let sandbox = try Sandbox()
    defer { sandbox.remove() }
    let client = try await sandbox.client()
    let table = try client.from("items")
    try await table.insert(["id": "p1", "title": "alpha", "user_id": "u1"])
    do {
      _ = try await table.select("title, author(name)").execute()
      XCTFail("a relational embed must be refused")
    } catch {
      XCTAssertEqual((error as? KizunaSyncError)?.code, "LOCAL_UNSUPPORTED")
    }
  }

  func testAnEmptyProjectionSegmentIsDropped() async throws {
    let sandbox = try Sandbox()
    defer { sandbox.remove() }
    let client = try await sandbox.client()
    let table = try client.from("items")
    try await table.insert(["id": "p1", "title": "alpha", "user_id": "u1"])
    let rows = try await table.select("title,,user_id").execute() as? [[String: Any]]
    XCTAssertEqual(rows?.count, 1)
    XCTAssertEqual(rows?.first?.keys.sorted(), ["title", "user_id"])
  }

  func testAPullOnlyTableRefusesALocalWrite() async throws {
    let sandbox = try Sandbox()
    defer { sandbox.remove() }
    let client = try await sandbox.client(
      declaring: ["items": KizunaSyncTableConfig(bucket: .byColumn("user_id"), syncMode: .pullOnly)]
    )
    do {
      try await client.from("items").insert(["title": "alpha", "user_id": "u1"])
      XCTFail("a local write to a pull-only table must be refused")
    } catch {
      XCTAssertEqual((error as? KizunaSyncError)?.code, "LOCAL_UNSUPPORTED")
    }
    let depth = try await client.outboxDepth()
    XCTAssertEqual(depth, 0, "the refused write never reached the outbox")
    await client.dispose()
  }

  func testAnOwnerBucketTakesTheSessionUser() async throws {
    let sandbox = try Sandbox()
    defer { sandbox.remove() }
    let client = try await sandbox.client(declaring: ["items": KizunaSyncTableConfig(bucket: .byOwner("user_id"))])
    try await client.setAccessToken(kizunasyncTestToken(subject: kizunasyncTestOwner))
    try await client.from("items").insert(["id": kizunasyncTestRowId, "title": "works on a plane"])

    let rows = try await client.from("items").select().eq("id", kizunasyncTestRowId).execute() as? [[String: Any]]
    XCTAssertEqual(rows?.first?["user_id"] as? String, kizunasyncTestOwner, "the local row carries the session user")
    let queued = try await client.inspect()["queued"] as? [[String: Any]]
    let columns = queued?.first?["columns"] as? [String: Any]
    XCTAssertEqual(columns?["user_id"] as? String, kizunasyncTestOwner, "the queued insert carries the session user")

    do {
      try await client.pullOnce()
    } catch let error as KizunaSyncError {
      XCTAssertNotEqual(error.code, "BUCKET_UNSET", "an owner bucket needs no setBucket")
    }
    await client.dispose()
  }
}

/// A value and the JSON type it holds, so an integer that comes back as text or as a fraction differs.
private func typedValue(_ value: Any?) -> String {
  switch value {
  case let text as String:
    return "string \(text)"
  case let number as NSNumber:
    return "\(CFNumberIsFloatType(number) ? "fraction" : "integer") \(number)"
  default:
    return "other \(String(describing: value))"
  }
}

private func rowKeyVectors(file: String = #filePath) throws -> [[String: Any]] {
  var directory = URL(fileURLWithPath: file)
  while directory.path != "/" {
    directory.deleteLastPathComponent()
    let found = directory.appendingPathComponent("packages/protocol/vectors/row-key-vectors.json")
    if let data = try? Data(contentsOf: found) {
      let document = try JSONSerialization.jsonObject(with: data) as? [String: Any]
      return try XCTUnwrap(document?["vectors"] as? [[String: Any]])
    }
  }
  return try XCTUnwrap(nil, "row-key-vectors.json is not above \(file)")
}

/// The fixed device identity every suite creates under. `create` refuses
/// anything that is not a uuid, because the server's registry column is one.
let kizunasyncTestClientId = "00000000-0000-4000-8000-0000000000c1"

/// The owner of a row that carries an attachment. `fromFile` refuses a
/// reference whose owner or key segment is not a uuid.
let kizunasyncTestOwner = "00000000-0000-4000-8000-0000000000a1"

/// The primary key of the row `kizunasyncTestOwner` owns.
let kizunasyncTestRowId = "00000000-0000-4000-8000-0000000000b1"

/**
 * The remote the suites create with: the packaged build requires one, and a
 * build without `http` refuses any. Nothing listens at the address. A call
 * without a token stops at `AUTH_SESSION_MISSING` before sending anything, and
 * the owner-bucket pull, which carries a token, fails to connect.
 */
let kizunasyncTestRemote: KizunaSyncRemoteConfig? =
  ProcessInfo.processInfo.environment["KSYNC_TEST_SCRIPTED_REMOTE"] == "1"
  ? nil
  : KizunaSyncRemoteConfig(url: "https://127.0.0.1:1", publishableKey: "pub-xxx")

/// An unsigned JWT naming `subject`: the engine reads the claim, and only the server verifies it.
private func kizunasyncTestToken(subject: String) -> String {
  func encoded(_ json: String) -> String {
    Data(json.utf8).base64EncodedString()
      .replacingOccurrences(of: "+", with: "-")
      .replacingOccurrences(of: "/", with: "_")
      .trimmingCharacters(in: CharacterSet(charactersIn: "="))
  }
  return "\(encoded(#"{"alg":"none"}"#)).\(encoded("{\"sub\":\"\(subject)\"}")).unsigned"
}

/// One temporary store plus the client over it, so each test owns its own file.
struct Sandbox {
  let directory: URL

  init() throws {
    directory = FileManager.default.temporaryDirectory
      .appendingPathComponent("kizunasync-surface-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
  }

  func client(tables: [String] = ["items"]) async throws -> KizunaSyncClient {
    var declared: [String: KizunaSyncTableConfig] = [:]
    for table in tables {
      declared[table] = KizunaSyncTableConfig(bucket: .byColumn("user_id"))
    }
    let client = try await client(declaring: declared)
    try await client.setBucket(["user_id": "u1"])
    return client
  }

  /// The same store, with the table declarations spelled out, for a case that
  /// needs a soft-delete column or a conflict mode.
  func client(declaring tables: [String: KizunaSyncTableConfig]) async throws -> KizunaSyncClient {
    let client = KizunaSyncClient()
    try await client.create(
      KizunaSyncClientConfig(
        clientId: kizunasyncTestClientId,
        tables: tables,
        databasePath: directory.appendingPathComponent("kizunasync.sqlite").path,
        remote: kizunasyncTestRemote
      )
    )
    return client
  }

  func remove() {
    try? FileManager.default.removeItem(at: directory)
  }
}

#endif
