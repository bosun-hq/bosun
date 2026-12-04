import Foundation

enum SnapshotFixture {
    @MainActor static func verify() async throws {
        let now = activityTimestamp()
        let controller = ActivityController.shared
        try await controller.reset()
        let membership = ActivityMembership(account: "acc_aaaaaaaaaaaaaaaaaaaaaaaaaa", device: "dev_bbbbbbbbbbbbbbbbbbbbbbbbbb", writers: [:])
        try await controller.configure(membership)
        try await controller.setPrivacy(true)
        guard let credential = try ActivityKeychain.credential() else { throw Failure.verification }

        let ids = ["thr_a", "thr_b", "thr_c", "thr_d"]
        let rows = ids.map { id in
            ["id": id, "title": String(repeating: "\"", count: 80), "machine": "Private machine", "runtime": "Codex",
             "state": id == "thr_a" ? "approval" : "running", "startedAt": now - 10_000, "currentStep": "Verifying results",
             "approvalItem": "itm_review", "progress": (0..<8).map { ["id": "\($0)" + String(repeating: "p", count: 120), "state": "running"] }] as [String: Any]
        }
        let threadData = try JSONSerialization.data(withJSONObject: rows)
        let threads = try JSONDecoder().decode([ActivityThread].self, from: threadData)
        let snapshot = ActivitySnapshot(counts: .init(running: 6, waiting: 1, approvals: 1, backgroundTasks: 2, subagents: 3),
                                        state: .approval, threads: threads, overflow: 3, recentCompletions: [],
                                        onlineMachines: [.init(id: "dev_a", name: "Private machine")], lastSync: now)
        try await controller.publish(snapshot)
        let sealed = try ActivitySealing.sealLocal(snapshot, credential: credential, expires: now + 300_000)
        guard try JSONEncoder().encode(BosunActivityAttributes.ContentState(sealed: sealed)).count <= 4_000,
              let current = ActivityPresentation.read(sealed: sealed, isStale: false),
              current.counts == snapshot.counts, current.threads.map(\.id) == ids, current.overflow == 3,
              current.reviewURL?.absoluteString == "bosun://thread/thr_a?item=itm_review",
              current.threads[0].elapsed(at: activityDate(now)) == 10,
              ActivityPresentation.read(sealed: sealed, isStale: true) == nil,
              ActivitySealing.open(sealed, credential: credential, now: now + 300_000, accept: ActivityKeychain.canAccept) == nil
        else { throw Failure.verification }

        let timeline = BosunSnapshotProvider.entries(at: activityDate(now))
        guard timeline.count == 2, timeline[0].presentation()?.onlineMachines.count == 1,
              timeline[1].presentation()?.isOffline == true, timeline[1].presentation()?.onlineMachines.isEmpty == true,
              timeline[1].presentation()?.lastSync == activityDate(now),
              BosunSnapshotProvider.entries(at: activityDate(now + 500_000)).count == 1
        else { throw Failure.verification }

        try await controller.setPrivacy(false)
        guard timeline[0].presentation()?.threads.isEmpty == true, timeline[0].presentation()?.showContent == false,
              ActivityPresentation.read(sealed: sealed, isStale: false)?.reviewURL == nil else { throw Failure.verification }
        try await controller.reset()
        guard timeline[0].presentation() == nil,
              BosunSnapshotProvider.entries(at: activityDate(now))[0].presentation() == nil else { throw Failure.verification }
    }

    private enum Failure: Error { case verification }
}
