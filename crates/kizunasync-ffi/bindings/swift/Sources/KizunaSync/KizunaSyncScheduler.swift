import Foundation
#if canImport(Network)
import Network
#endif
#if canImport(KizunaSyncFfi)
import KizunaSyncFfi
#endif

/// Why an out-of-band sync was requested.
public enum KizunaSyncWakeReason: String, Sendable {
  /// The periodic tick.
  case poll
  /// The app came back to the foreground.
  case foreground
  /// The network path became satisfied.
  case path
  /// The app rang the doorbell, usually from a realtime message.
  case doorbell
  /// A local write left the client's outbox with something to push.
  case localWrite
  /// The scheduler started.
  case start
}

/// What the automatic loop is doing right now.
public enum KizunaSyncSyncPhase: String, Sendable {
  /// Nothing in flight and no failure streak.
  case idle
  /// An attempt is running.
  case syncing
  /// The last attempt failed and the next one is armed further out.
  case backoff
  /// The attempt in flight has occupied the slot for two ticks.
  case stalled
  /// The path gate is shut.
  case offline
}

/// The failure the last attempt reported.
public struct KizunaSyncSyncHealthError: Equatable, Sendable {
  /// The stable catalog code when the failure carried one, else nil.
  public let code: String?
  /// The failure text.
  public let message: String
  /// When the client recorded the failure.
  public let at: Date

  /// Record one failure.
  public init(code: String?, message: String, at: Date) {
    self.code = code
    self.message = message
    self.at = at
  }
}

/// An observable snapshot of the automatic loop.
public struct KizunaSyncSyncHealth: Equatable, Sendable {
  /// What the loop is doing right now.
  public var phase: KizunaSyncSyncPhase
  /// How many attempts have failed in a row.
  public var consecutiveFailures: Int
  /// When the next armed attempt is due; nil when none is armed.
  public var nextAttemptAt: Date?
  /// When the attempt now in flight started; nil when idle.
  public var attemptStartedAt: Date?
  /// When the last attempt that settled successfully finished; nil before the first.
  public var lastSuccessAt: Date?
  /// The failure the last attempt reported; nil after a success.
  public var lastError: KizunaSyncSyncHealthError?
  /**
   * Whether the server has blocked this client until `reset()` runs. It is the
   * checkpoint's soft block, read through the `needsReset` source the app
   * passed; a scheduler built without one reports false.
   */
  public var needsReset: Bool = false
}

/**
 * The network-path source the scheduler gates on. `KizunaSyncNetworkPathMonitor`
 * backs it with `NWPathMonitor`; a test injects its own so arming and
 * re-arming are observable without a live path.
 */
public protocol KizunaSyncPathMonitor: AnyObject {
  /// Begin reporting. `onSatisfied` is called with the current state and again
  /// on every change.
  func start(onSatisfied: @escaping @Sendable (Bool) -> Void)
  /// Stop reporting. Idempotent.
  func cancel()
}

#if canImport(Network)
/**
 * `NWPathMonitor` behind the scheduler's path gate. Each `start` arms a fresh
 * monitor, because a cancelled `NWPathMonitor` cannot be restarted.
 */
public final class KizunaSyncNetworkPathMonitor: KizunaSyncPathMonitor, @unchecked Sendable {
  private let lock = NSLock()
  private var monitor: NWPathMonitor?

  /// Build a monitor over the system's path.
  public init() {}

  /// Arm a fresh `NWPathMonitor` and report every path change through it.
  public func start(onSatisfied: @escaping @Sendable (Bool) -> Void) {
    cancel()
    let armed = NWPathMonitor()
    /**
     * `cancel()` does not retract a block already dispatched on the monitor's
     * queue, so the handler checks that this monitor is still the armed one.
     * Without it a late delivery shuts a gate nothing can reopen.
     */
    armed.pathUpdateHandler = { [weak self, weak armed] path in
      guard let self, let armed, self.isArmed(armed) else { return }
      onSatisfied(path.status == .satisfied)
    }
    lock.lock()
    monitor = armed
    lock.unlock()
    armed.start(queue: DispatchQueue(label: "com.kizunasync.kizunasync.path"))
  }

  /// Cancel the armed monitor, if any. Idempotent.
  public func cancel() {
    lock.lock()
    let armed = monitor
    monitor = nil
    lock.unlock()
    armed?.cancel()
  }

  private func isArmed(_ other: NWPathMonitor) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    return monitor === other
  }
}
#endif

#if canImport(KizunaSyncFfi)

private let kizunasyncMaxBackoff: TimeInterval = 30
private let kizunasyncStalledAttemptTicks = 2

/**
 * Host scheduler over one client: it syncs once at start, on its own timer, on
 * every local write to that client, and on the wake sources below.
 * Connectivity and foreground are OS concerns. The doorbell is a callback the
 * app wires from supabase-swift realtime. Refresh the user JWT **before**
 * `sync()` so a backgrounded session does not poll with a dead Bearer.
 */
public final class KizunaSyncScheduler: @unchecked Sendable {
  /// Assigning restarts a running timer, so a new interval takes effect at once.
  public var pollInterval: TimeInterval {
    get { locked { storedPollInterval } }
    set {
      locked { storedPollInterval = newValue }
      restartTimer()
    }
  }

  /**
   * Assigning restarts a running timer, so the next wake is a full interval
   * away from the swap rather than firing on the old schedule.
   */
  public var refreshSession: () async -> Bool {
    get { locked { storedRefreshSession } }
    set {
      locked { storedRefreshSession = newValue }
      restartTimer()
    }
  }

  /// The work of one run: the client's `sync()` unless the app passed its own.
  public var sync: () async throws -> Void {
    get { locked { storedSync } }
    set { locked { storedSync = newValue } }
  }

  /**
   * Assigning on a running scheduler arms or cancels the monitor at once.
   * Turning it off reopens the gate, so "ungated" holds from that moment.
   */
  public var monitorPath: Bool {
    get { locked { storedMonitorPath } }
    set {
      stateLock.lock()
      guard storedMonitorPath != newValue else {
        stateLock.unlock()
        return
      }
      storedMonitorPath = newValue
      let resumed = updatePathGate()
      stateLock.unlock()
      if resumed { wake(reason: .path) }
      applySources()
    }
  }

  /**
   * Receives whatever `sync` threw, and a local-write subscription the client
   * refused. Unset, a failed run is dropped and the next wake tries again: the
   * behavior an offline device needs.
   */
  public var onError: ((Error) -> Void)? {
    get { locked { storedOnError } }
    set { locked { storedOnError = newValue } }
  }

  private let client: KizunaSyncClient
  private let pathMonitor: KizunaSyncPathMonitor?
  private let foregroundSource: KizunaSyncForegroundSource?
  private let realtime: KizunaSyncRealtimeWakeup?
  private let realtimeTopics: [String]
  private let needsResetSource: (@Sendable () async -> Bool)?
  private let jitterSource: @Sendable () -> Double
  /// The current attempt and any wake it owes change together under healthLock.
  private var trailing = false
  /// Open until the monitor starts; the monitor owns the gate while it runs.
  private var pathSatisfied = true
  private let healthLock = NSLock()
  private var consecutiveFailures = 0
  private var attemptStartedAt: Date?
  private var lastSuccessAt: Date?
  private var lastError: KizunaSyncSyncHealthError?
  private var stallTicks = 0
  private var nextAttemptAt: Date?
  private var needsReset = false
  private var healthListeners: [UInt64: @Sendable (KizunaSyncSyncHealth) -> Void] = [:]
  private var nextHealthId: UInt64 = 1

  /**
   * Guards the settings and the lifecycle fields below: the app assigns them,
   * and `start`, `stop`, and every run read them, each from whichever thread it
   * happens to be on.
   */
  private let stateLock = NSLock()
  private var storedPollInterval: TimeInterval
  private var storedRefreshSession: () async -> Bool
  private var storedSync: () async throws -> Void
  private var storedMonitorPath: Bool
  private var storedOnError: ((Error) -> Void)?
  private var timer: Timer?
  private var running: Bool { subscriptionGeneration != nil }
  private var generation: UInt64 = 0
  private var subscriptionGeneration: UInt64?
  private var monitorGeneration: UInt64?
  private var installedSubscriptions: UInt64?
  private var installedMonitor: UInt64?
  private var changingSources = false
  private var realtimeSubscription: KizunaSyncRealtimeSubscription?
  private var releaseLocalWrites: (@Sendable () -> Void)?

  /**
   * `client` is the one the scheduler syncs and watches: a local write to it
   * wakes a run, and `sync` left nil runs its `sync()`. Pass `sync` to run more
   * than that, such as a refresh of what the screen shows.
   * `pathMonitor` left nil takes the system monitor. An app then gates on
   * connectivity by default; a test injects its own source.
   * `observeForeground` left true takes the platform's did-become-active
   * notification. A backgrounded app then syncs on the way back in; pass false,
   * or a `foregroundSource` of your own, to take that over. `realtime` is the
   * doorbell the app's own Supabase channel rings: the scheduler subscribes to
   * `kizunasync:<table>` for each of `realtimeTables` and syncs on every message.
   * `needsReset` is read after each attempt and published on the health
   * snapshot; wire it to `client.checkpoint().softBlocked`. `jitterSource`
   * draws the jitter fraction in `[0, 1)`; pass a constant in tests to make the
   * armed delay deterministic.
   */
  public init(
    client: KizunaSyncClient,
    pollInterval: TimeInterval = 15,
    monitorPath: Bool = true,
    pathMonitor: KizunaSyncPathMonitor? = nil,
    observeForeground: Bool = true,
    foregroundSource: KizunaSyncForegroundSource? = nil,
    realtime: KizunaSyncRealtimeWakeup? = nil,
    realtimeTables: [String] = [],
    refreshSession: @escaping () async -> Bool,
    sync: (() async throws -> Void)? = nil,
    onError: ((Error) -> Void)? = nil,
    jitterSource: @Sendable @escaping () -> Double = { Double.random(in: 0..<1) },
    needsReset: (@Sendable () async -> Bool)? = nil
  ) {
    self.client = client
    self.storedPollInterval = pollInterval
    self.storedMonitorPath = monitorPath
    self.pathMonitor = pathMonitor ?? Self.systemPathMonitor()
    self.foregroundSource = observeForeground
      ? (foregroundSource ?? KizunaSyncNotificationForegroundSource())
      : nil
    self.realtime = realtime
    self.realtimeTopics = realtimeTables.map { "kizunasync:\($0)" }
    self.needsResetSource = needsReset
    self.storedRefreshSession = refreshSession
    self.storedSync = sync ?? { try await client.sync() }
    self.storedOnError = onError
    self.jitterSource = jitterSource
  }

  private static func systemPathMonitor() -> KizunaSyncPathMonitor? {
#if canImport(Network)
    return KizunaSyncNetworkPathMonitor()
#else
    return nil
#endif
  }

  /**
   * Arm the poll timer, the path monitor, the foreground source, the realtime
   * doorbell and the client's local-write events, then run one attempt, so the
   * first pull does not wait for the first tick. Idempotent.
   */
  public func start() {
    stateLock.lock()
    if running {
      stateLock.unlock()
      return
    }
    generation &+= 1
    subscriptionGeneration = generation
    updatePathGate()
    stateLock.unlock()
    restartTimer()
    applySources()
  }

  /// Disarm every source and publish the disarmed health.
  public func stop() {
    stateLock.lock()
    subscriptionGeneration = nil
    updatePathGate()
    stateLock.unlock()
    restartTimer()
    applySources()
  }

  /// Request an attempt now. Every reason other than `poll` is fresh external
  /// evidence, so it clears the failure streak first.
  public func wake(reason: KizunaSyncWakeReason = .doorbell) {
    if reason != .poll {
      clearFailures()
    }
    Task { await self.run(reason: reason) }
  }

  /// The loop's current state.
  public func health() -> KizunaSyncSyncHealth {
    snapshotHealth()
  }

  /// Observe every transition. The handler is called once with the current
  /// snapshot. Returns an unsubscribe function.
  public func onHealth(
    _ handler: @escaping @Sendable (KizunaSyncSyncHealth) -> Void
  ) -> () -> Void {
    healthLock.lock()
    let id = nextHealthId
    nextHealthId += 1
    healthListeners[id] = handler
    healthLock.unlock()
    handler(snapshotHealth())
    return { [weak self] in
      self?.healthLock.lock()
      self?.healthListeners.removeValue(forKey: id)
      self?.healthLock.unlock()
    }
  }

  /// Call from SwiftUI `scenePhase == .active` (or UIKit foreground).
  public func notifyForeground() {
    wake(reason: .foreground)
  }

  /// Call when the app tracks reachability itself instead of gating on the monitor.
  public func notifyOnline() {
    wake(reason: .path)
  }

  /**
   * `Timer.invalidate()` is only legal on the thread the timer was installed
   * on, and this one lives on the main run loop, so every arm and disarm hops
   * there first. It is also the single path that disarms: `stop()` clears
   * `running` and calls this, and `installTimer` then installs nothing.
   */
  private func restartTimer() {
    if Thread.isMainThread {
      installTimer()
    } else {
      DispatchQueue.main.async { [weak self] in self?.installTimer() }
    }
  }

  /**
   * Main thread only. It re-reads `running` under the lock: a `stop()` that
   * landed while the hop was in flight wins, and no timer survives it. The
   * timer fires once. Every tick arms the next one itself, so jitter and
   * backoff are recomputed per arm.
   */
  private func installTimer() {
    var armedAt: Date?
    timer?.invalidate()
    timer = nil
    let (current, interval) = locked { (subscriptionGeneration, storedPollInterval) }
    if let current, interval > 0 {
      // The app's jitter source can read settings or stop the scheduler.
      let delay = armDelay(interval: interval)
      guard timer == nil, locked({ subscriptionGeneration == current && storedPollInterval == interval }) else { return }
      armedAt = Date().addingTimeInterval(delay)
      let armed = Timer(timeInterval: delay, repeats: false) { [weak self] _ in
        guard let self, self.isCurrent(current) else { return }
        self.tick()
      }
      RunLoop.main.add(armed, forMode: .common)
      timer = armed
    }
    healthLock.lock()
    nextAttemptAt = armedAt
    healthLock.unlock()
    publishHealth()
  }

  /**
   * Arm the next tick BEFORE the attempt. Nothing the attempt does, including
   * never settling, is then allowed to decide whether there is a next tick.
   */
  private func tick() {
    restartTimer()
    Task { await self.run(reason: .poll) }
  }

  /**
   * Full jitter in `[delay/2, delay]` so many devices de-sync rather than
   * stampede a recovering server. The streak grows the delay exponentially up
   * to 30 seconds and never below the interval the caller configured, so a
   * deliberately slow poll is never sped up by a failure.
   */
  private func armDelay(interval: TimeInterval) -> TimeInterval {
    healthLock.lock()
    let failures = consecutiveFailures
    healthLock.unlock()
    let ceiling = max(interval, kizunasyncMaxBackoff)
    let grown = failures > 0
      ? min(interval * pow(2, Double(failures)), ceiling)
      : interval
    return grown / 2 + jitterSource() * (grown / 2)
  }

  /**
   * Update the gate and invalidate retired callbacks under stateLock. The new
   * setting takes effect even if a previous monitor is still inside cancel().
   */
  @discardableResult
  private func updatePathGate() -> Bool {
    guard pathMonitor != nil else { return false }
    if running && storedMonitorPath {
      generation &+= 1
      monitorGeneration = generation
      setPathSatisfied(false)
      return false
    }
    monitorGeneration = nil
    return setPathSatisfied(true) && running
  }

  /**
   * One caller finishes each start or cancellation before installing a replacement.
   * Sources can call back synchronously, so we drop the lock around every operation
   * and read the latest requested generation when it returns.
   */
  private func applySources() {
    stateLock.lock()
    if changingSources {
      stateLock.unlock()
      return
    }
    changingSources = true
    while let change = nextSourceChange() {
      stateLock.unlock()
      change()
      stateLock.lock()
    }
    changingSources = false
    stateLock.unlock()
  }

  private func nextSourceChange() -> (() -> Void)? {
    if let monitor = pathMonitor, installedMonitor != monitorGeneration {
      if installedMonitor != nil {
        installedMonitor = nil
        return monitor.cancel
      }
      if let current = monitorGeneration {
        installedMonitor = current
        return { [self] in
          monitor.start { [weak self] satisfied in
            self?.reportPath(satisfied, generation: current)
          }
        }
      }
    }
    guard installedSubscriptions != subscriptionGeneration else { return nil }
    if installedSubscriptions != nil {
      installedSubscriptions = nil
      let release = releaseLocalWrites
      releaseLocalWrites = nil
      return {
        self.foregroundSource?.stop()
        self.realtimeSubscription?.cancel()
        self.realtimeSubscription = nil
        release?()
      }
    }
    guard let current = subscriptionGeneration else { return nil }
    installedSubscriptions = current
    return { self.startSubscriptions(generation: current) }
  }

  private func startSubscriptions(generation: UInt64) {
    foregroundSource?.start { [weak self] in
      guard let self, self.isCurrent(generation) else { return }
      self.notifyForeground()
    }
    if let realtime, !realtimeTopics.isEmpty {
      realtimeSubscription = realtime.subscribe(topics: realtimeTopics) { [weak self] in
        guard let self, self.isCurrent(generation) else { return }
        self.wake(reason: .doorbell)
      }
    }
    guard isCurrent(generation) else { return }
    startLocalWrites(generation: generation)
    wake(reason: .start)
  }

  private func isCurrent(_ generation: UInt64) -> Bool {
    locked { subscriptionGeneration == generation }
  }

  /**
   * The subscription can finish after stop() or a later start(). In that case
   * its events wake nothing and the client gets its handle back immediately.
   */
  private func startLocalWrites(generation: UInt64) {
    Task { [self] in
      do {
        let release = try await self.client.on { [weak self] event in
          guard case .queueDepth(let depth) = event, depth > 0 else { return }
          guard let self, self.isCurrent(generation) else { return }
          self.wake(reason: .localWrite)
        }
        let adopted = locked {
          guard subscriptionGeneration == generation else { return false }
          releaseLocalWrites = release
          return true
        }
        if !adopted { release() }
      } catch {
        if self.isCurrent(generation) {
          self.onError?(error)
        }
      }
    }
  }

  private func reportPath(_ satisfied: Bool, generation: UInt64) {
    // A callback in flight at cancel() can arrive after the next monitor has taken over.
    let resumed = locked {
      monitorGeneration == generation && setPathSatisfied(satisfied)
    }
    if resumed {
      wake(reason: .path)
    }
  }

  private func run(reason: KizunaSyncWakeReason) async {
    guard beginRun(reason: reason) else { return }
    publishHealth()
    var failure: Error?
    var attempted = false
    let hasSession = await refreshSession()
    if hasSession {
      attempted = true
      do {
        try await sync()
      } catch {
        failure = error
        onError?(error)
      }
    }
    await readNeedsReset()
    finishRun(failure: failure, attempted: attempted)
  }

  /**
   * Read the checkpoint's soft block after the attempt, so a `RESET_REQUIRED`
   * the server just sent reaches the snapshot the UI renders.
   */
  private func readNeedsReset() async {
    guard let needsResetSource else { return }
    storeNeedsReset(await needsResetSource())
  }

  /// The lock is taken synchronously: `NSLock` is unavailable from an async
  /// context and is an error in the Swift 6 language mode.
  private func storeNeedsReset(_ blocked: Bool) {
    healthLock.lock()
    needsReset = blocked
    healthLock.unlock()
  }

  /**
   * Answers whether this wake owns the in-flight slot. Busy, a wake books the
   * one catch-up run because it is fresh evidence the run under way may
   * predate it, while a plain poll tick is dropped: booking one would turn a
   * sync that merely takes longer than the interval into a back-to-back loop.
   */
  private func beginRun(reason: KizunaSyncWakeReason) -> Bool {
    healthLock.lock()
    if !pathSatisfied {
      healthLock.unlock()
      publishHealth()
      return false
    }
    if attemptStartedAt == nil {
      attemptStartedAt = Date()
      healthLock.unlock()
      return true
    }
    if reason != .poll {
      trailing = true
      healthLock.unlock()
      return false
    }
    // Count a stall only once, and keep the slot until the request settles.
    if stallTicks >= kizunasyncStalledAttemptTicks {
      healthLock.unlock()
      return false
    }
    stallTicks += 1
    let crossed = stallTicks == kizunasyncStalledAttemptTicks
    if crossed {
      consecutiveFailures += 1
      trailing = true
    }
    healthLock.unlock()
    if crossed { restartTimer() }
    return false
  }

  /// A `KizunaSyncError` carries its catalog code across; anything else the app's
  /// `sync` closure threw has none, so the snapshot reports the text alone.
  private func effectiveHealthError(_ error: Error) -> KizunaSyncSyncHealthError {
    if let kizunasync = error as? KizunaSyncError {
      return KizunaSyncSyncHealthError(code: kizunasync.code, message: kizunasync.message, at: Date())
    }
    return KizunaSyncSyncHealthError(code: nil, message: String(describing: error), at: Date())
  }

  private func snapshotHealth() -> KizunaSyncSyncHealth {
    healthLock.lock()
    defer { healthLock.unlock() }
    let phase: KizunaSyncSyncPhase
    if !pathSatisfied {
      phase = .offline
    } else if attemptStartedAt != nil {
      phase = stallTicks >= kizunasyncStalledAttemptTicks ? .stalled : .syncing
    } else if consecutiveFailures > 0 {
      phase = .backoff
    } else {
      phase = .idle
    }
    return KizunaSyncSyncHealth(
      phase: phase,
      consecutiveFailures: consecutiveFailures,
      nextAttemptAt: nextAttemptAt,
      attemptStartedAt: attemptStartedAt,
      lastSuccessAt: lastSuccessAt,
      lastError: lastError,
      needsReset: needsReset
    )
  }

  private func publishHealth() {
    let snapshot = snapshotHealth()
    healthLock.lock()
    let listeners = Array(healthListeners.values)
    healthLock.unlock()
    for listener in listeners {
      listener(snapshot)
    }
  }

  private func clearFailures() {
    healthLock.lock()
    let moved = consecutiveFailures > 0 || lastError != nil
    consecutiveFailures = 0
    lastError = nil
    healthLock.unlock()
    /// The streak decides the armed delay, so clearing it re-arms at the base.
    if moved {
      restartTimer()
    } else {
      publishHealth()
    }
  }

  private func finishRun(failure: Error?, attempted: Bool) {
    let error = failure.map(effectiveHealthError)
    healthLock.lock()
    attemptStartedAt = nil
    stallTicks = 0
    let catchUp = trailing
    trailing = false
    var streakMoved = false
    if attempted {
      if let error {
        consecutiveFailures += 1
        lastError = error
        streakMoved = true
      } else {
        streakMoved = consecutiveFailures > 0
        consecutiveFailures = 0
        lastSuccessAt = Date()
        lastError = nil
      }
    }
    healthLock.unlock()

    if catchUp {
      /**
       * The catch-up run is owed to a wake or a stall, not to fresh evidence of
       * its own, so it runs without clearing the streak.
       */
      restartTimer()
      Task { await self.run(reason: .doorbell) }
      return
    }
    if streakMoved {
      restartTimer()
    } else {
      publishHealth()
    }
  }

  /// `stateLock` is not reentrant, so a caller that already holds it reads the stored field instead.
  private func locked<T>(_ body: () -> T) -> T {
    stateLock.lock()
    defer { stateLock.unlock() }
    return body()
  }

  /// Answers true when the path just came back, which is the caller's cue to wake a run.
  @discardableResult
  private func setPathSatisfied(_ satisfied: Bool) -> Bool {
    healthLock.lock()
    defer { healthLock.unlock() }
    let resumed = satisfied && !pathSatisfied
    pathSatisfied = satisfied
    return resumed
  }
}

#endif
