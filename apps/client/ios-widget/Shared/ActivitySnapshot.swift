import Foundation

enum ActivityState: String, Codable, Sendable {
    case running, waiting, approval, failed, completed, idle

    var isTerminal: Bool { self == .failed || self == .completed }
}

struct ActivityProgressSegment: Codable, Equatable, Identifiable, Sendable {
    enum State: String, Codable, Sendable {
        case pending, running, waiting, done, failed, cancelled, interrupted
    }

    let id: String
    let state: State
}

struct ActivityThread: Codable, Equatable, Identifiable, Sendable {
    let id: String
    let title: String?
    let machine: String?
    let runtime: String?
    let state: ActivityState
    var currentStep: String?
    private let startedAtMillis: Int?
    private let endedAtMillis: Int?
    let updatedAt: Int?
    var progress: [ActivityProgressSegment]
    let approvalItem: String?

    var startedAt: Date? { startedAtMillis.map(activityDate) }
    var endedAt: Date? { endedAtMillis.map(activityDate) }
    var url: URL? { BosunWidgetLinks.thread(id) }
    var approvalURL: URL? { state == .approval ? BosunWidgetLinks.thread(id, item: approvalItem) : nil }

    func elapsed(at now: Date) -> TimeInterval? {
        startedAt.map { max(0, (endedAt ?? now).timeIntervalSince($0)) }
    }

    init(id: String, title: String?, state: ActivityState) {
        self.id = id
        self.title = title
        self.state = state
        machine = nil
        runtime = nil
        currentStep = nil
        startedAtMillis = nil
        endedAtMillis = nil
        updatedAt = nil
        progress = []
        approvalItem = nil
    }

    var valid: Bool {
        BosunWidgetLinks.isID(id) && state != .idle && approvalItem.map(BosunWidgetLinks.isID) != false
            && progress.count <= 8 && progress.allSatisfy { BosunWidgetLinks.isID($0.id) }
    }

    private enum CodingKeys: String, CodingKey {
        case id, title, machine, runtime, state, currentStep, updatedAt, progress, approvalItem
        case startedAtMillis = "startedAt", endedAtMillis = "endedAt"
    }
}

struct ActivityMachine: Codable, Equatable, Identifiable, Sendable {
    let id: String
    let name: String
}

struct ActivityRunID: Codable, Equatable, Sendable {
    let thread: String
    let run: String

    var valid: Bool { BosunWidgetLinks.isID(thread) && BosunWidgetLinks.isID(run) }
}

struct ActivitySnapshot: Codable, Equatable, Sendable {
    let counts: ActivityCounts
    let state: ActivityState
    var threads: [ActivityThread]
    var overflow: Int
    var recentCompletions: [ActivityThread]
    var onlineMachines: [ActivityMachine]
    var lastSync: Int
    var activeRuns: [ActivityRunID]?
    var terminalRun: ActivityRunID?
    var partial: Bool?

    var valid: Bool {
        counts.valid && (0...9_007_199_254_740_991).contains(overflow) && lastSync > 0
            && threads.count <= 4 && recentCompletions.count <= 3 && threads.allSatisfy(\.valid)
            && recentCompletions.allSatisfy { $0.valid && $0.state == .completed }
            && activeRuns?.allSatisfy(\.valid) != false && terminalRun?.valid != false
            && (counts.active ? state == counts.activeState : state == .idle || state.isTerminal)
    }

    func presentation() -> ActivityPresentation {
        ActivityPresentation(counts: counts, partial: partial == true, state: state, threads: threads, overflow: overflow,
                             lastSync: activityDate(lastSync), recentCompletions: recentCompletions,
                             onlineMachines: onlineMachines)
    }
}

enum BosunWidgetLinks {
    static let threads = URL(string: "bosun://threads")!

    static func isID(_ id: String) -> Bool {
        (1...128).contains(id.utf8.count) && id.utf8.allSatisfy {
            (65...90).contains($0) || (97...122).contains($0) || (48...57).contains($0) || [46, 95, 58, 45].contains($0)
        }
    }

    static func thread(_ id: String, item: String? = nil) -> URL? {
        guard isID(id), item.map(isID) != false else { return nil }
        var url = URLComponents()
        url.scheme = "bosun"
        url.host = "thread"
        url.path = "/\(id)"
        if let item { url.queryItems = [URLQueryItem(name: "item", value: item)] }
        return url.url
    }
}

func activityDate(_ milliseconds: Int) -> Date {
    Date(timeIntervalSince1970: Double(milliseconds) / 1_000)
}
