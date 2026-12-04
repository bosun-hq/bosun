import Foundation
import WidgetKit

/// Entries persist ciphertext. Resolve the current credential and privacy preference each time a widget renders.
struct BosunSnapshotEntry: TimelineEntry {
    let date: Date
    let isOffline: Bool
    fileprivate let sealed: Data?

    func presentation() -> ActivityPresentation? {
        guard let sealed, let credential = try? ActivityKeychain.credential(),
              let snapshot = ActivitySealing.openSnapshot(sealed, credential: credential) else { return nil }
        var value = snapshot.presentation().withVisibility(ActivityKeychain.showsContent())
        value.isOffline = isOffline || date.timeIntervalSince(activityDate(snapshot.lastSync)) >= BosunSnapshotProvider.freshness
        if value.isOffline { value.onlineMachines = [] }
        return value
    }
}

struct BosunSnapshotProvider: TimelineProvider {
    static let freshness: TimeInterval = 5 * 60

    func placeholder(in context: Context) -> BosunSnapshotEntry {
        BosunSnapshotEntry(date: .now, isOffline: true, sealed: nil)
    }

    func getSnapshot(in context: Context, completion: @escaping (BosunSnapshotEntry) -> Void) {
        completion(Self.entries(at: .now)[0])
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<BosunSnapshotEntry>) -> Void) {
        completion(Timeline(entries: Self.entries(at: .now), policy: .never))
    }

    static func entries(at now: Date) -> [BosunSnapshotEntry] {
        guard let sealed = try? ActivityKeychain.snapshot(), let credential = try? ActivityKeychain.credential(),
              let snapshot = ActivitySealing.openSnapshot(sealed, credential: credential) else {
            return [.init(date: now, isOffline: true, sealed: nil)]
        }
        let deadline = activityDate(snapshot.lastSync).addingTimeInterval(freshness)
        if now >= deadline { return [.init(date: now, isOffline: true, sealed: sealed)] }
        return [.init(date: now, isOffline: false, sealed: sealed), .init(date: deadline, isOffline: true, sealed: sealed)]
    }
}
