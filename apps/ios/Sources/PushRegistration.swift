import UIKit
import UserNotifications

/// The notification permission and this phone's APNs token.
@MainActor
final class PushRegistration: NSObject {
    static let shared = PushRegistration()
    /// Apple answers at once or, without a connection, not at all.
    private static let answerLimit: Duration = .seconds(10)

    var changed: (() -> Void)?
    private var token: String?
    private var waiting: [CheckedContinuation<String?, Never>] = []

    func received(_ data: Data?) {
        let next = data.map { $0.map { String(format: "%02x", $0) }.joined() }
        let renewed = next != nil && token != nil && next != token
        token = next
        answer(next)
        if renewed { changed?() }
    }

    private func answer(_ token: String?) {
        let answered = waiting
        waiting = []
        for continuation in answered { continuation.resume(returning: token) }
    }

    func permission() async -> String {
        switch await UNUserNotificationCenter.current().notificationSettings().authorizationStatus {
        case .notDetermined: "default"
        case .denied: "denied"
        default: "granted"
        }
    }

    func request() async -> String {
        _ = try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound])
        return await permission()
    }

    /// Nil when Apple gives this build no token, for example without the push entitlement.
    func currentToken() async -> String? {
        if let token { return token }
        return await withCheckedContinuation { continuation in
            waiting.append(continuation)
            guard waiting.count == 1 else { return }
            UIApplication.shared.registerForRemoteNotifications()
            Task {
                try? await Task.sleep(for: Self.answerLimit)
                answer(nil)
            }
        }
    }

    func clear() {
        token = nil
        UIApplication.shared.unregisterForRemoteNotifications()
        UNUserNotificationCenter.current().removeAllDeliveredNotifications()
    }
}

extension PushRegistration: UNUserNotificationCenterDelegate {
    /// An open app is connected, and shows what happened by itself.
    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter, willPresent notification: UNNotification
    ) async -> UNNotificationPresentationOptions {
        []
    }
}
