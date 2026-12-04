import ActivityKit
import Foundation

struct BosunActivityAttributes: ActivityAttributes {
    struct ContentState: Codable, Hashable {
        let sealed: String
    }
}

struct ActivityCounts: Codable, Equatable, Sendable {
    var running: Int
    var waiting: Int
    var approvals: Int
    var failed: Int
    var backgroundTasks: Int
    var subagents: Int

    init(running: Int = 0, waiting: Int = 0, approvals: Int = 0,
         failed: Int = 0, backgroundTasks: Int = 0, subagents: Int = 0) {
        self.running = running
        self.waiting = waiting
        self.approvals = approvals
        self.failed = failed
        self.backgroundTasks = backgroundTasks
        self.subagents = subagents
    }

    init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        self.init(running: try fields.decode(Int.self, forKey: .running),
                  waiting: try fields.decode(Int.self, forKey: .waiting),
                  approvals: try fields.decode(Int.self, forKey: .approvals),
                  failed: try fields.decodeIfPresent(Int.self, forKey: .failed) ?? 0,
                  backgroundTasks: try fields.decodeIfPresent(Int.self, forKey: .backgroundTasks) ?? 0,
                  subagents: try fields.decodeIfPresent(Int.self, forKey: .subagents) ?? 0)
    }

    var valid: Bool {
        let limit = 9_007_199_254_740_991
        return [running, waiting, failed, backgroundTasks, subagents].allSatisfy { (0...limit).contains($0) }
            && (0...waiting).contains(approvals)
    }

    var active: Bool { running > 0 || waiting > 0 }

    var activeState: ActivityState {
        if approvals > 0 { return .approval }
        if running > 0 { return .running }
        return waiting > 0 ? .waiting : .idle
    }

    mutating func add(_ counts: Self) {
        running += counts.running
        waiting += counts.waiting
        approvals += counts.approvals
    }
}

struct ActivityPresentation: Sendable {
    var counts = ActivityCounts()
    var partial = false
    var reviewThread: String?
    var state: ActivityState = .idle
    var threads: [ActivityThread] = []
    var overflow = 0
    var lastSync: Date?
    var showContent = false
    var recentCompletions: [ActivityThread] = []
    var onlineMachines: [ActivityMachine] = []
    var isOffline = false

    var reviewURL: URL? {
        guard showContent else { return nil }
        return threads.first(where: { $0.state == .approval })?.approvalURL
            ?? reviewThread.flatMap { BosunWidgetLinks.thread($0) }
    }

    static func read(sealed: String, isStale: Bool) -> Self? {
        guard !isStale, let credential = try? ActivityKeychain.credential(),
              let verified = ActivitySealing.open(sealed, credential: credential, now: activityTimestamp(),
                                                  accept: ActivityKeychain.accept) else { return nil }
        return verified.withVisibility(ActivityKeychain.showsContent())
    }

    func withVisibility(_ visible: Bool) -> Self {
        var value = self
        value.showContent = visible
        if !visible {
            value.threads = []
            value.reviewThread = nil
            value.recentCompletions = []
            value.onlineMachines = []
        }
        return value
    }
}

func activityTimestamp(_ date: Date = .now) -> Int {
    Int(date.timeIntervalSince1970 * 1_000)
}
