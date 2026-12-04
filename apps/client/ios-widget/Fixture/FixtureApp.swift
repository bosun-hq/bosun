import ActivityKit
import SwiftUI

@main
struct ActivityFixtureApp: App {
    var body: some Scene {
        WindowGroup { FixtureView() }
    }
}

private struct FixtureView: View {
    @State private var status = "Ready"

    var body: some View {
        VStack(spacing: 16) {
            Text(status)
            Button("Start") { Task { await perform(.init(running: 2, waiting: 2, approvals: 1), status: "Started") } }
            Button("Update") { Task { await perform(.init(running: 1, waiting: 1, approvals: 1), status: "Updated") } }
            Button("End") { Task { await perform(.init(), status: "Ended") } }
            Button("Verify sealed status") {
                Task {
                    do {
                        try await RemoteFixture.verifyAndStart()
                        status = "Verified"
                    } catch { status = "Failed" }
                }
            }
            Button("Verify widget timeline") {
                Task {
                    do {
                        try await SnapshotFixture.verify()
                        status = "Timeline verified"
                    } catch { status = "Failed" }
                }
            }
            Button("Clear") {
                Task {
                    do {
                        try await Self.bridge(["command": "reset"])
                        status = "Cleared"
                    } catch { status = "Failed" }
                }
            }
        }
    }

    @MainActor
    private func perform(_ counts: ActivityCounts, status: String) async {
        do {
            try await Self.bridge(["command": "configure", "value": [
                "account": "acc_aaaaaaaaaaaaaaaaaaaaaaaaaa", "device": "dev_bbbbbbbbbbbbbbbbbbbbbbbbbb",
                "writers": [String: String](),
            ]])
            let previous = Activity<BosunActivityAttributes>.activities.first { $0.activityState == .active }
            let now = activityTimestamp()
            let run = ["thread": "thr_fixture", "run": "itm_turn"]
            var snapshot: [String: Any] = [
                "counts": ["running": counts.running, "waiting": counts.waiting, "approvals": counts.approvals],
                "state": counts.active ? counts.activeState.rawValue : "completed",
                "threads": [], "overflow": 0, "recentCompletions": [], "onlineMachines": [],
                "lastSync": now,
            ]
            if counts.active {
                snapshot["activeRuns"] = [run]
            } else {
                snapshot["terminalRun"] = run
                snapshot["threads"] = [["id": "thr_fixture", "state": "completed", "progress": [],
                                        "startedAt": now - 60_000, "endedAt": now - 30_000]]
            }
            try await Self.bridge(["command": "publish", "value": snapshot])
            let credential = try ActivityKeychain.credential()
            for _ in 0..<30 {
                let active = Activity<BosunActivityAttributes>.activities
                    .first { $0.activityState == .active || $0.activityState == .stale }
                if !counts.active, active == nil, let previous, let credential,
                   previous.content.staleDate?.timeIntervalSinceNow ?? 0 > 14_300,
                   ActivitySealing.open(previous.content.state.sealed, credential: credential, now: activityTimestamp(),
                                        accept: ActivityKeychain.canAccept)?.state == .completed {
                    self.status = status
                    return
                }
                if counts.active, let credential, let active,
                   ActivitySealing.open(active.content.state.sealed, credential: credential, now: activityTimestamp(),
                                        accept: ActivityKeychain.accept)?.counts == counts {
                    self.status = status
                    return
                }
                try await Task.sleep(for: .milliseconds(100))
            }
            self.status = "Failed"
        } catch {
            self.status = "Failed"
        }
    }

    private static func bridge(_ command: [String: Any]) async throws {
        let data = try JSONSerialization.data(withJSONObject: command)
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, any Error>) in
            let context = UInt(bitPattern: Unmanaged.passRetained(Completion(continuation)).toOpaque())
            data.withUnsafeBytes {
                bosunLiveActivityCommand($0.bindMemory(to: UInt8.self).baseAddress!, $0.count, context) { id, status, _, _ in
                    let result = Unmanaged<Completion>.fromOpaque(UnsafeRawPointer(bitPattern: id)!).takeRetainedValue()
                    if status == 0 { result.continuation.resume() }
                    else { result.continuation.resume(throwing: Completion.Failure.bridge) }
                }
            }
        }
    }

    private final class Completion {
        let continuation: CheckedContinuation<Void, any Error>
        init(_ continuation: CheckedContinuation<Void, any Error>) { self.continuation = continuation }
        enum Failure: Error { case bridge }
    }
}
