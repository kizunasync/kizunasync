import Foundation
import XCTest

@testable import KizunaSync

#if canImport(KizunaSyncFfi)
import KizunaSyncFfi

private enum Step: CaseIterable {
  case poll, settleOk, settleFail, wake, pathDown, pathUp, lateReport, stopOrStart, nextInterval, toggleMonitor
}

private let fractions: [Double] = [0, 0.5, 0.25, 0.999999, 0.75]
private let intervals: [TimeInterval] = [8, 45, 0]

/// What the scheduler reference pages say the loop does, folded over the steps alone.
private struct Contract {
  private(set) var isRunning = false
  private(set) var monitorsPath = true
  private(set) var interval = intervals[0]
  private(set) var isInFlight = false
  private(set) var started = 0
  private(set) var streak = 0
  private var isGateOpen = true
  private var isCatchUpOwed = false
  private var ticksOnAttempt = 0
  private var intervalIndex = 0

  var isOffline: Bool { !isGateOpen }

  var isStalled: Bool { isGateOpen && isInFlight && ticksOnAttempt >= 2 }

  /// A base of 8 s grows to 16 and 30 s with the streak; a base of 45 s is already past the ceiling.
  var delay: TimeInterval { interval == 45 ? 45 : [8, 16, 30][min(streak, 2)] }

  mutating func start() {
    isRunning = true
    isGateOpen = !monitorsPath
    wake()
  }

  mutating func stop() {
    isRunning = false
    isGateOpen = true
  }

  mutating func nextInterval() -> TimeInterval {
    intervalIndex += 1
    interval = intervals[intervalIndex % intervals.count]
    return interval
  }

  /// Arming shuts the gate until a report; turning the gate off resumes a held loop.
  mutating func toggleMonitor() -> Bool {
    monitorsPath.toggle()
    guard isRunning else { return monitorsPath }
    if monitorsPath {
      isGateOpen = false
    } else {
      open(true)
    }
    return monitorsPath
  }

  mutating func report(_ satisfied: Bool) {
    guard isRunning, monitorsPath else { return }
    open(satisfied)
  }

  /// A wake that is not a poll tick.
  mutating func wake() {
    streak = 0
    attempt()
  }

  mutating func tick() {
    guard isGateOpen else { return }
    guard isInFlight else {
      begin()
      return
    }
    ticksOnAttempt += 1
    if ticksOnAttempt == 2 {
      streak += 1
      isCatchUpOwed = true
    }
  }

  mutating func settle(failed: Bool) {
    isInFlight = false
    streak = failed ? streak + 1 : 0
    if isCatchUpOwed {
      isCatchUpOwed = false
      attempt()
    }
  }

  private mutating func open(_ satisfied: Bool) {
    let resumes = satisfied && !isGateOpen
    isGateOpen = satisfied
    if resumes {
      wake()
    }
  }

  private mutating func attempt() {
    guard isGateOpen else { return }
    if isInFlight {
      isCatchUpOwed = true
    } else {
      begin()
    }
  }

  private mutating func begin() {
    isInFlight = true
    ticksOnAttempt = 0
    started += 1
  }
}

/// Holds every attempt until the test settles it.
private final class Attempts: @unchecked Sendable {
  private let lock = NSLock()
  private var open: [CheckedContinuation<Void, Error>] = []
  private var count = 0
  private var most = 0

  var started: Int { lock.withLock { count } }
  var inFlight: Int { lock.withLock { open.count } }
  var mostInFlight: Int { lock.withLock { most } }

  func run() async throws {
    try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
      lock.withLock {
        count += 1
        open.append(continuation)
        most = max(most, open.count)
      }
    }
  }

  func settle(_ failure: Error?) {
    let attempt = lock.withLock { open.isEmpty ? nil : open.removeFirst() }
    if let failure {
      attempt?.resume(throwing: failure)
    } else {
      attempt?.resume()
    }
  }
}

private final class Jitter: @unchecked Sendable {
  private let lock = NSLock()
  private var count = 0
  private var value: Double = 0

  var draws: Int { lock.withLock { count } }
  var last: Double { lock.withLock { value } }

  func draw() -> Double {
    lock.withLock {
      value = fractions[count % fractions.count]
      count += 1
      return value
    }
  }
}

/// Keeps its callback after `cancel()`, so a report already in flight can still arrive.
private final class LatePathMonitor: KizunaSyncPathMonitor, @unchecked Sendable {
  private let lock = NSLock()
  private var callback: (@Sendable (Bool) -> Void)?
  private var retired: (@Sendable (Bool) -> Void)?

  func start(onSatisfied: @escaping @Sendable (Bool) -> Void) {
    lock.withLock { callback = onSatisfied }
  }

  func cancel() {
    lock.withLock {
      retired = callback
      callback = nil
    }
  }

  func report(_ satisfied: Bool) {
    lock.withLock { callback }?(satisfied)
  }

  func reportAfterCancel(_ satisfied: Bool) {
    lock.withLock { retired }?(satisfied)
  }
}

/// Accepts the event subscription and never emits.
private final class SilentEngine: KizunaSyncFfi.KizunaSyncEngine, @unchecked Sendable {
  init() {
    super.init(noHandle: KizunaSyncFfi.KizunaSyncEngine.NoHandle())
  }

  required init(unsafeFromHandle handle: UInt64) {
    fatalError("SilentEngine is never lifted from a handle")
  }

  override func subscribe(observer: EventObserver) throws -> UInt64 { 7 }

  override func unsubscribe(subscriptionId: UInt64) throws {}
}

/// One scheduler driven step by step beside its `Contract`.
private final class Loop {
  let steps: [Step]
  private(set) var contract = Contract()
  private let attempts = Attempts()
  private let jitter = Jitter()
  private let monitor = LatePathMonitor()
  private let scheduler: KizunaSyncScheduler
  private var drawnBetween = (from: Date.distantPast, to: Date.distantPast)
  private var drawsBeforeStep = 0

  init(_ steps: [Step], client: KizunaSyncClient) {
    self.steps = steps
    let attempts = attempts
    let jitter = jitter
    scheduler = KizunaSyncScheduler(
      client: client,
      pollInterval: intervals[0],
      monitorPath: true,
      pathMonitor: monitor,
      observeForeground: false,
      refreshSession: { true },
      sync: { try await attempts.run() },
      jitterSource: { jitter.draw() }
    )
  }

  /// Step 0 starts the scheduler, step 1 reports a satisfied path, the rest are the sequence.
  func apply(_ index: Int) {
    drawsBeforeStep = jitter.draws
    switch index {
    case 0:
      contract.start()
      scheduler.start()
    case 1:
      contract.report(true)
      monitor.report(true)
    default:
      guard index - 2 < steps.count else { return }
      take(steps[index - 2])
    }
  }

  func mismatch(since: Date) -> String? {
    let health = scheduler.health()
    let window = jitter.draws == drawsBeforeStep ? drawnBetween : (from: since, to: Date())
    if !contract.isRunning || contract.interval == 0 {
      if let next = health.nextAttemptAt {
        return "rule 1: nothing to arm, yet \(next.timeIntervalSince(since)) s from the step is reported"
      }
    } else {
      let delay = contract.delay / 2 + jitter.last * (contract.delay / 2)
      guard let next = health.nextAttemptAt else { return "rule 1: no attempt is armed" }
      let armedAt = next.addingTimeInterval(-delay)
      let slack = 0.05
      if armedAt < window.from.addingTimeInterval(-slack) || armedAt > window.to.addingTimeInterval(slack) {
        return "rule 1: a delay of \(delay) s puts the arm \(armedAt.timeIntervalSince(window.from)) s after the draw"
      }
    }
    if (health.phase == .offline) != contract.isOffline {
      return "rule 2: phase \(health.phase), offline expected \(contract.isOffline)"
    }
    if (health.phase == .stalled) != contract.isStalled {
      return "rule 2: phase \(health.phase), stalled expected \(contract.isStalled)"
    }
    if health.consecutiveFailures != contract.streak {
      return "rule 3: streak \(health.consecutiveFailures), expected \(contract.streak)"
    }
    let inFlight = contract.isInFlight ? 1 : 0
    if attempts.started != contract.started || attempts.inFlight != inFlight || attempts.mostInFlight > 1
      || (health.attemptStartedAt != nil) != contract.isInFlight
    {
      return "rule 3: \(attempts.started) syncs started, \(attempts.inFlight) in flight, at most "
        + "\(attempts.mostInFlight) at once, expected \(contract.started) and \(inFlight)"
    }
    return nil
  }

  func keepWindow(since: Date) {
    if jitter.draws != drawsBeforeStep {
      drawnBetween = (from: since, to: Date())
    }
  }

  /// Stops the loop and settles what it holds; true once nothing is left waiting.
  func drain() -> Bool {
    scheduler.stop()
    let isIdle = attempts.inFlight == 0 && scheduler.health().attemptStartedAt == nil
    attempts.settle(nil)
    return isIdle
  }

  private func take(_ step: Step) {
    switch step {
    case .poll:
      contract.tick()
      scheduler.wake(reason: .poll)
    case .settleOk:
      settle(nil)
    case .settleFail:
      settle(KizunaSyncError.engine(code: "STORE", message: "disk full"))
    case .wake:
      contract.wake()
      scheduler.wake(reason: .doorbell)
    case .pathDown:
      contract.report(false)
      monitor.report(false)
    case .pathUp:
      contract.report(true)
      monitor.report(true)
    case .lateReport:
      monitor.reportAfterCancel(contract.isOffline)
    case .stopOrStart:
      if contract.isRunning {
        contract.stop()
        scheduler.stop()
      } else {
        contract.start()
        scheduler.start()
      }
    case .nextInterval:
      scheduler.pollInterval = contract.nextInterval()
    case .toggleMonitor:
      scheduler.monitorPath = contract.toggleMonitor()
    }
  }

  private func settle(_ failure: Error?) {
    guard contract.isInFlight else { return }
    contract.settle(failed: failure != nil)
    attempts.settle(failure)
  }
}

final class KizunaSyncSchedulerPropertyTests: XCTestCase {
  func testEverySequenceOfSettingsAndPathReportsKeepsTheLoopHonest() {
    var sequences: [[Step]] = []
    var prefixes: [[Step]] = [[]]
    for _ in 1...3 {
      prefixes = prefixes.flatMap { prefix in Step.allCases.map { prefix + [$0] } }
      sequences += prefixes
    }
    XCTAssertEqual(sequences.count, 1110)
    sequences += [
      [.stopOrStart, .stopOrStart, .pathUp, .lateReport],
      [.toggleMonitor, .toggleMonitor, .pathUp, .lateReport],
      [.poll, .poll, .wake, .poll, .poll],
    ]

    let client = KizunaSyncClient(engine: SilentEngine())
    let loops = sequences.map { Loop($0, client: client) }
    defer {
      _ = spin(upTo: 2) { loops.reduce(true) { isIdle, loop in loop.drain() && isIdle } }
    }

    // All in lockstep, shortest sequence first, so the first mismatch is already minimal.
    for index in 0..<7 {
      let since = Date()
      loops.forEach { $0.apply(index) }
      _ = spin(upTo: 2) { loops.allSatisfy { $0.mismatch(since: since) == nil } }
      spin(0.05)
      for loop in loops {
        if let mismatch = loop.mismatch(since: since) {
          let done = loop.steps.prefix(max(index - 1, 0)).map { "\($0)" }.joined(separator: ", ")
          XCTFail("after start, path up, [\(done)] (step \(index)): \(mismatch)")
          return
        }
        loop.keepWindow(since: since)
      }
    }
  }

  private func spin(_ seconds: TimeInterval) {
    RunLoop.current.run(until: Date().addingTimeInterval(seconds))
  }

  @discardableResult
  private func spin(upTo seconds: TimeInterval, until condition: () -> Bool) -> Bool {
    let deadline = Date().addingTimeInterval(seconds)
    while !condition() {
      if Date() >= deadline {
        return false
      }
      spin(0.005)
    }
    return true
  }
}

#endif
