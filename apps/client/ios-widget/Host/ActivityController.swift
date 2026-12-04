@preconcurrency import ActivityKit
import Foundation
import ObjectiveC
import UIKit
import UserNotifications
import WidgetKit

@MainActor
final class ActivityController {
    typealias LiveActivity = Activity<BosunActivityAttributes>

    struct Tokens: Encodable {
        let key: String
        let start: String?
        let update: String?
    }

    static let shared = ActivityController()
    private var current: LiveActivity?
    private var localActivities = Set<String>()
    private var knownActivities = Set<String>()
    private var verifiedRemote = Set<String>()
    private var membership: ActivityMembership?
    private var startToken: Data?
    private var updateToken: Data?
    private var handles: [Task<Void, Never>] = []
    private var tokenTask: Task<Void, Never>?
    private var stateTask: Task<Void, Never>?
    private var dismissed = false
    private var ending = Set<String>()
    private var lastLocal: (snapshot: ActivitySnapshot, sealed: String, at: Int)?
    private var lastTimelineReload = 0
    private var operation: Task<Void, Never>?
    private var notification: Data?
    private var registeredNotifications = false
    private var requestedPermission = false

    func enqueue(_ action: @escaping @MainActor () async -> Void) {
        let previous = operation
        operation = Task {
            await previous?.value
            await action()
        }
    }

    func configure(_ membership: ActivityMembership) async throws {
        guard membership.valid else { throw Failure.unavailable }
        if let old = try ActivityKeychain.credential(),
           old.membership.account != membership.account || old.membership.device != membership.device {
            try await reset()
        }
        _ = try ActivityKeychain.configure(membership)
        if self.membership != membership {
            lastLocal = nil
            verifiedRemote.removeAll()
        }
        self.membership = membership
        refreshActivity()
        if handles.isEmpty {
            handles = [
                Task { [weak self] in
                    for await token in LiveActivity.pushToStartTokenUpdates {
                        guard !Task.isCancelled else { return }
                        self?.startToken = token
                    }
                },
                Task { [weak self] in
                    for await _ in LiveActivity.activityUpdates {
                        guard !Task.isCancelled else { return }
                        self?.enqueue { [weak self] in
                            guard let self else { return }
                            await self.dismissDuplicates(of: self.refreshActivity())
                        }
                    }
                },
            ]
        }
    }

    func tokens() throws -> Tokens? {
        guard membership != nil, ActivityAuthorizationInfo().areActivitiesEnabled,
              let credential = try ActivityKeychain.credential(), let key = credential.recipient?.publicKey
        else { return nil }
        refreshActivity()
        return Tokens(
            key: activityBase64(key.rawRepresentation),
            start: (LiveActivity.pushToStartToken ?? startToken).flatMap(Self.token),
            update: current.flatMap { ($0.pushToken ?? updateToken).flatMap(Self.token) }
        )
    }

    func notificationToken() async -> String? {
        guard membership != nil else { return nil }
        let app = UIApplication.shared
        let center = UNUserNotificationCenter.current()
        var authorization = await center.notificationSettings().authorizationStatus
        if authorization == .notDetermined && app.applicationState == .active && !requestedPermission {
            requestedPermission = true
            _ = try? await center.requestAuthorization(options: [.alert, .sound, .badge])
            authorization = await center.notificationSettings().authorizationStatus
        }
        guard authorization == .authorized || authorization == .provisional || authorization == .ephemeral else {
            if registeredNotifications { app.unregisterForRemoteNotifications() }
            notification = nil
            registeredNotifications = false
            return nil
        }
        if app.applicationState == .active && !registeredNotifications && installNotificationCallback(app) {
            registeredNotifications = true
            app.registerForRemoteNotifications()
        }
        return notification.flatMap(Self.token)
    }

    private func installNotificationCallback(_ app: UIApplication) -> Bool {
        guard let delegate = app.delegate, let type = object_getClass(delegate) else { return false }
        let success = #selector(UIApplicationDelegate.application(_:didRegisterForRemoteNotificationsWithDeviceToken:))
        if let method = class_getInstanceMethod(type, success) {
            return method_getImplementation(method) == Self.tokenCallback
        }
        // The NSH 0.6.1 app delegate has no APNs callback. Add ours without replacing any delegate method.
        return class_addMethod(type, success, Self.tokenCallback, "v@:@@")
    }

    private static let tokenCallback: IMP = {
        let receive: @convention(block) (AnyObject, UIApplication, NSData) -> Void = { _, _, data in
            let bytes = Data(bytes: data.bytes, count: data.length)
            MainActor.assumeIsolated {
                shared.notification = bytes
            }
        }
        return imp_implementationWithBlock(receive)
    }()

    func setPrivacy(_ visible: Bool) async throws {
        do {
            guard try ActivityKeychain.setShowsContent(visible) else { return }
        } catch {
            // An unreadable or unwritable preference must not leave a previously visible snapshot in use.
            if !visible { try await reset() }
            throw error
        }
        WidgetCenter.shared.reloadAllTimelines()
        _ = refreshActivity()
        if let current, localActivities.contains(current.id) {
            await current.update(current.content)
        }
    }

    func publish(_ snapshot: ActivitySnapshot) async throws {
        guard snapshot.valid, membership != nil, let credential = try ActivityKeychain.credential() else { throw Failure.unavailable }
        // Match a signed turn that was visible in the preceding active snapshot. Writer and phone clocks can differ.
        var linger = false
        if snapshot.state.isTerminal, let run = snapshot.terminalRun, let previous = try ActivityKeychain.snapshot() {
            linger = ActivitySealing.openSnapshot(previous, credential: credential)?.activeRuns?.contains(run) == true
        }
        try ActivityKeychain.storeSnapshot(ActivitySealing.sealSnapshot(snapshot, credential: credential))
        let now = activityTimestamp()
        if now - lastTimelineReload >= 60_000 {
            lastTimelineReload = now
            WidgetCenter.shared.reloadAllTimelines()
        }
        let open = refreshActivity()
        if let current, !localActivities.contains(current.id) {
            await dismissDuplicates(of: open)
            return
        }
        if !snapshot.counts.active {
            dismissed = false
            guard let selected = current else { return }
            let final = try content(snapshot, expires: now + (linger ? 14_400_000 : ActivitySealing.lifetime))
            ending.formUnion(open.map(\.id))
            select(nil)
            for activity in open {
                if activity.id == selected.id {
                    await activity.end(final, dismissalPolicy: linger ? .after(.now.addingTimeInterval(14_400)) : .immediate)
                } else {
                    await activity.end(nil, dismissalPolicy: .immediate)
                }
            }
            return
        }
        guard ActivityAuthorizationInfo().areActivitiesEnabled, !dismissed else { return }
        await dismissDuplicates(of: open)
        if let current, let lastLocal, current.content.state.sealed == lastLocal.sealed, now - lastLocal.at < 60_000 {
            var untimed = snapshot
            untimed.lastSync = lastLocal.snapshot.lastSync
            if untimed == lastLocal.snapshot { return }
        }
        if let current {
            await current.update(try content(snapshot, expires: now + ActivitySealing.lifetime))
        } else if UIApplication.shared.applicationState == .active {
            let state = try content(snapshot, expires: now + ActivitySealing.lifetime)
            // A local Activity remains available when push capability or Simulator tokens are unavailable.
            let activity = (try? LiveActivity.request(attributes: BosunActivityAttributes(), content: state, pushType: .token))
                ?? (try? LiveActivity.request(attributes: BosunActivityAttributes(), content: state, pushType: nil))
            guard let activity else { throw Failure.unavailable }
            localActivities.insert(activity.id)
            knownActivities.insert(activity.id)
            select(activity)
        }
    }

    func reset() async throws {
        membership = nil
        handles.forEach { $0.cancel() }
        handles.removeAll()
        startToken = nil
        UIApplication.shared.unregisterForRemoteNotifications()
        let center = UNUserNotificationCenter.current()
        center.removeAllPendingNotificationRequests()
        center.removeAllDeliveredNotifications()
        notification = nil
        registeredNotifications = false
        lastLocal = nil
        lastTimelineReload = 0
        dismissed = false
        select(nil)
        localActivities.removeAll()
        knownActivities.removeAll()
        verifiedRemote.removeAll()
        let deletion = Result { try ActivityKeychain.clear() }
        WidgetCenter.shared.reloadAllTimelines()
        let activities = LiveActivity.activities
        ending.formUnion(activities.map(\.id))
        for activity in activities {
            await activity.end(nil, dismissalPolicy: .immediate)
        }
        try? await center.setBadgeCount(0)
        try deletion.get()
    }

    private func content(_ snapshot: ActivitySnapshot, expires: Int) throws -> ActivityContent<BosunActivityAttributes.ContentState> {
        guard let credential = try ActivityKeychain.credential() else { throw Failure.unavailable }
        let now = activityTimestamp()
        let sealed = try ActivitySealing.sealLocal(snapshot, credential: credential, expires: expires)
        lastLocal = (snapshot, sealed, now)
        return ActivityContent(state: .init(sealed: sealed), staleDate: activityDate(expires))
    }

    private func dismissDuplicates(of open: [LiveActivity]) async {
        guard let current else { return }
        let superseded = open.filter { $0.id != current.id }
        ending.formUnion(superseded.map(\.id))
        for activity in superseded { await activity.end(nil, dismissalPolicy: .immediate) }
    }

    @discardableResult
    private func refreshActivity() -> [LiveActivity] {
        let live = LiveActivity.activities.filter { $0.activityState == .active || $0.activityState == .stale }
        ending.formIntersection(live.map(\.id))
        // Restore surviving local activities after a relaunch from their device-sealed state.
        // Once known, an activity keeps its owner for the current host lifetime.
        let visibleIDs = Set(live.map(\.id))
        localActivities.formIntersection(visibleIDs)
        knownActivities.formIntersection(visibleIDs)
        verifiedRemote.formIntersection(visibleIDs)
        let credential = try? ActivityKeychain.credential()
        let now = activityTimestamp()
        for activity in live {
            let sealed = activity.content.state.sealed
            if knownActivities.insert(activity.id).inserted, sealed.hasPrefix("local.") {
                localActivities.insert(activity.id)
            } else if !verifiedRemote.contains(activity.id), !sealed.hasPrefix("local."), let credential,
                      ActivitySealing.open(sealed, credential: credential, now: now, accept: ActivityKeychain.canAccept) != nil {
                // Only authenticated remote state can take over a locally started Activity ID.
                verifiedRemote.insert(activity.id)
                localActivities.remove(activity.id)
            }
        }
        let active = live.filter { !ending.contains($0.id) }
        // Adopt an Activity started by APNs so its individual update token can be registered.
        let selected = active.first(where: { verifiedRemote.contains($0.id) && $0.id == current?.id })
            ?? active.first(where: { verifiedRemote.contains($0.id) })
            ?? active.first(where: { localActivities.contains($0.id) && $0.id == current?.id })
            ?? active.first(where: { localActivities.contains($0.id) })
        select(selected)
        return active
    }

    private func select(_ activity: LiveActivity?) {
        guard current?.id != activity?.id else { return }
        tokenTask?.cancel()
        stateTask?.cancel()
        current = activity
        updateToken = activity?.pushToken
        guard let activity else { return }
        tokenTask = Task { [weak self] in
            for await token in activity.pushTokenUpdates {
                guard !Task.isCancelled else { return }
                self?.updateToken = token
            }
        }
        stateTask = Task { [weak self] in
            for await state in activity.activityStateUpdates {
                guard !Task.isCancelled else { return }
                if state == .dismissed || state == .ended {
                    if state == .dismissed { self?.dismissed = true }
                    self?.select(nil)
                    return
                }
            }
        }
    }

    private static func token(_ token: Data) -> String? {
        guard (1...256).contains(token.count) else { return nil }
        return token.map { String(format: "%02x", $0) }.joined()
    }

    private enum Failure: Error { case unavailable }
}
