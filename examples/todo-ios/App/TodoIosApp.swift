import SwiftUI
import TodoIosCore
import KizunaSync

@main
struct TodoIosApp: App {
  @StateObject private var store = TodoStore()

  var body: some Scene {
    WindowGroup {
      TabView {
        BoardView(store: store)
          .tabItem { Label("Board", systemImage: "checklist") }
        CacheView(store: store)
          .tabItem { Label("Cache", systemImage: "internaldrive") }
        SettingsView(store: store)
          .tabItem { Label("Settings", systemImage: "gear") }
      }
      .task {
        await store.boot()
        #if targetEnvironment(simulator)
        await store.verifyLocalWrite()
        #endif
      }
    }
  }
}

@MainActor
final class TodoStore: ObservableObject {
  @Published var titles: [String] = []
  @Published var depth: Int = 0
  @Published var draft: String = "" {
    didSet {
      let clamped = TodoBoard.clampedTitle(draft)

      if clamped != draft {
        draft = clamped
      }
    }
  }
  @Published var error: String?
  @Published var needsReset = false
  /// Why sync is blocked, from the checkpoint: `identity_changed` when the local
  /// data belongs to another user than the token's, otherwise a server refusal.
  @Published var softBlockReason: String?
  @Published var rejections: [KizunaSyncRejection] = []
  @Published var overwrites: [KizunaSyncOverwrite] = []
  /// Off stops the automatic sync loop; on starts it again, which syncs once right away.
  @Published var liveSync = true {
    didSet {
      if liveSync {
        scheduler?.start()
      } else {
        scheduler?.stop()
      }
    }
  }
  @Published var supabaseURL = ProcessInfo.processInfo.environment["SUPABASE_URL"] ?? ""
  @Published var publishableKey =
    ProcessInfo.processInfo.environment["SUPABASE_PUBLISHABLE_KEY"]
    ?? ProcessInfo.processInfo.environment["SUPABASE_ANON_KEY"]
    ?? ""
  @Published var accessToken = ProcessInfo.processInfo.environment["SUPABASE_ACCESS_TOKEN"] ?? ""

  @Published private var client: KizunaSyncClient?
  @Published private(set) var busy = false
  @Published private(set) var localOnly = false
  var canAdd: Bool { client != nil && !busy && !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
  var canSync: Bool { client != nil && !localOnly }
  private var scheduler: KizunaSyncScheduler?
  private var unsubscribeHealth: (() -> Void)?
  private var databasePath: String {
    #if targetEnvironment(simulator)
    if probe != nil {
      return FileManager.default.temporaryDirectory.appendingPathComponent("kizunasync-smoke.sqlite").path
    }
    #endif
    let dir = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
    try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    return dir.appendingPathComponent("kizunasync-todos.sqlite").path
  }

  /// The device identity the server's `_clients` registry keys on. It is a uuid
  /// and it outlives a launch, so retention sees one device rather than one per
  /// run.
  private var deviceId: String {
    let key = "kizunasync.clientId"
    if let existing = UserDefaults.standard.string(forKey: key) {
      return existing
    }
    let minted = UUID().uuidString.lowercased()
    UserDefaults.standard.set(minted, forKey: key)
    return minted
  }

  /// Disposes whatever client Reconnect is replacing before opening the new
  /// one: both would otherwise hold the same SQLite file at databasePath open
  /// at once.
  func boot() async {
    guard !busy else { return }
    busy = true
    defer { busy = false }
    scheduler?.stop()
    scheduler = nil
    unsubscribeHealth?()
    unsubscribeHealth = nil
    let previous = client
    client = nil
    titles = []
    depth = 0
    rejections = []
    overwrites = []
    needsReset = false
    softBlockReason = nil
    error = nil
    await previous?.dispose()
    let board = TodoBoard.appConfig(
      clientId: deviceId,
      databasePath: databasePath,
      supabaseURL: supabaseURL,
      publishableKey: publishableKey,
      accessToken: accessToken
    )
    localOnly = board.localOnly
    guard board.config.remote != nil else {
      error = "Enter a Supabase URL and publishable key in Settings, or clear all three fields for the local board."
      return
    }
    do {
      let next = KizunaSyncClient()
      try await next.create(board.config)
      client = next
      if !localOnly { startScheduler(next) }
      try await refresh()
    } catch {
      self.error = String(describing: error)
    }
  }

  func add() async {
    guard canAdd, let client else { return }
    let submitted = draft
    let title = submitted.trimmingCharacters(in: .whitespacesAndNewlines)
    busy = true
    defer { busy = false }
    do {
      try await client.apply(
        table: TodoBoard.table,
        pk: UUID().uuidString,
        op: .insert,
        columns: ["title": title, "user_id": "local-dev", "done": false],
        mutationId: UUID().uuidString
      )
      if draft == submitted { draft = "" }
      try await refresh()
    } catch {
      self.error = String(describing: error)
    }
  }

  #if targetEnvironment(simulator)
  private var probe: String? {
    ProcessInfo.processInfo.environment["KSYNC_TODO_PROBE"].flatMap { UUID(uuidString: $0)?.uuidString }
  }

  func verifyLocalWrite() async {
    guard localOnly, let probe else { return }
    let before = depth
    draft = probe
    await add()
    guard draft.isEmpty, depth == before + 1, titles.contains(probe) else { return }
    let documents = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
    let receipt = documents.appendingPathComponent("kizunasync-todo.txt")
    do {
      try probe.write(to: receipt, atomically: true, encoding: .utf8)
    } catch {
      self.error = String(describing: error)
    }
  }
  #endif

  func refresh() async throws {
    guard let client else { return }
    let pending = try await client.outboxDepth()
    let raw = try await client.query(table: TodoBoard.table, plan: ["cardinality": "many"])
    let rejected = try await client.rejections()
    let overwritten = try await client.overwrites()
    let checkpoint = try await client.checkpoint()
    guard self.client === client else { return }
    depth = pending
    let rows = raw as? [[String: Any]] ?? []
    titles = rows.compactMap { row in
      if let title = row["title"] as? String { return title }
      if let columns = row["columns"] as? [String: Any] { return columns["title"] as? String }
      return nil
    }
    rejections = rejected
    overwrites = overwritten
    needsReset = checkpoint.softBlocked
    softBlockReason = checkpoint.softBlockReason
  }

  /// The way out of a soft block: drop the local database and rehydrate from the
  /// server on the next pull. The sandbox paths the engine answers with are the
  /// attachment bytes the app still has to delete; this shell declares no
  /// attachment column, so the list is empty.
  func resetLocal() async {
    guard canSync, needsReset, !busy, let client else { return }
    busy = true
    defer { busy = false }
    do {
      _ = try await client.reset()
      needsReset = false
      softBlockReason = nil
      try await refresh()
      try await client.sync()
      try await refresh()
    } catch {
      self.error = String(describing: error)
    }
  }

  func dismissOverwrite(_ entry: KizunaSyncOverwrite) async {
    guard canSync, !busy, let client else { return }
    busy = true
    defer { busy = false }
    do {
      _ = try await client.dismissOverwrite(entry.id)
      try await refresh()
    } catch {
      self.error = String(describing: error)
    }
  }

  private func startScheduler(_ client: KizunaSyncClient) {
    let next = KizunaSyncScheduler(
      client: client,
      monitorPath: true,
      refreshSession: { [weak self] in
        guard let self else { return false }
        guard self.client === client, !self.accessToken.isEmpty else { return false }
        do {
          try await client.setAccessToken(self.accessToken)
        } catch {
          if self.client === client { self.error = String(describing: error) }
          return false
        }
        return self.client === client
      },
      sync: { [weak self] in
        try await client.sync()
        guard self?.client === client else { return }
        try await self?.refresh()
      },
      onError: { [weak self] error in
        Task { @MainActor in
          guard self?.client === client else { return }
          self?.error = String(describing: error)
        }
      },
      needsReset: { (try? await client.checkpoint().softBlocked) ?? false }
    )
    scheduler = next
    unsubscribeHealth = next.onHealth { [weak self] health in
      Task { @MainActor in
        guard self?.client === client else { return }
        if let lastError = health.lastError {
          self?.error = lastError.message
        }
        self?.needsReset = health.needsReset
        let reason = health.needsReset ? try? await client.checkpoint().softBlockReason : nil
        guard self?.client === client, self?.needsReset == health.needsReset else { return }
        self?.softBlockReason = reason
      }
    }
    if liveSync {
      next.start()
    }
  }
}

struct BoardView: View {
  @ObservedObject var store: TodoStore

  var body: some View {
    NavigationStack {
      List {
        if store.localOnly {
          Text("These todos stay on this device. Connect in Settings to open a separate synced board.")
        }
        if let error = store.error {
          Text(error).foregroundStyle(.red)
        }
        ForEach(store.titles, id: \.self) { Text($0) }
      }
        .navigationTitle("Board")
        .safeAreaInset(edge: .bottom) {
          HStack {
            TextField("New todo", text: $store.draft)
            Button("Add") { Task { await store.add() } }
              .disabled(!store.canAdd)
          }
          .padding()
        }
    }
  }
}

struct CacheView: View {
  @ObservedObject var store: TodoStore

  var body: some View {
    List {
      LabeledContent("Outbox", value: "\(store.depth)")
      if let error = store.error {
        Text(error).foregroundStyle(.red)
      }
      if store.canSync && store.needsReset {
        Section("Sync blocked") {
          Text(
            store.softBlockReason == "identity_changed"
              ? "The local data belongs to another user than the one signed in, so sync is blocked until reset() runs."
              : "The server refused this client, so sync is blocked until reset() runs."
          )
          Button("Reset local database") { Task { await store.resetLocal() } }
            .disabled(store.busy)
        }
      }
      Section("Rejections") {
        if store.rejections.isEmpty {
          Text("None")
        }
        ForEach(store.rejections, id: \.mutationId) { rejection in
          LabeledContent(rejection.table, value: rejection.reason)
        }
      }
      Section("Overwrites") {
        if store.overwrites.isEmpty {
          Text("None")
        }
        ForEach(store.overwrites, id: \.id) { entry in
          LabeledContent("\(entry.table).\(entry.column)", value: entry.conflictMode)
            .swipeActions {
              Button("Dismiss") { Task { await store.dismissOverwrite(entry) } }
            }
        }
      }
    }
    .navigationTitle("Cache")
  }
}

struct SettingsView: View {
  @ObservedObject var store: TodoStore

  var body: some View {
    Form {
      if store.canSync {
        Toggle("Live sync", isOn: $store.liveSync)
      }
      TextField("Supabase URL", text: $store.supabaseURL)
        .textInputAutocapitalization(.never)
      SecureField("Publishable key", text: $store.publishableKey)
      SecureField("Session JWT", text: $store.accessToken)
      Button("Reconnect") { Task { await store.boot() } }
        .disabled(store.busy)
      if let error = store.error {
        Text(error).foregroundStyle(.red)
      }
    }
    .navigationTitle("Settings")
  }
}
