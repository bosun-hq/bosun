import Foundation
import Security
import UIKit

/// The entries the page may keep in the Keychain.
struct Keychain {
    enum Failure: Error { case unknownEntry, status(OSStatus) }

    /// Differs between the production app and every other build, so that neither opens the other's entries.
    private static let prefix = Bundle.main.object(forInfoDictionaryKey: "BosunKeychainPrefix") as! String

    private let service: String
    private let account: String
    private let accessible: CFString
    /// iCloud Keychain brings the entry to the person's other Apple devices.
    private let synced: Bool

    /// Nil for an entry the page has no business with.
    init?(store: String, name: String) {
        account = name
        switch store {
        case "device" where name == "device-signing-key" || name == "device-encryption-key",
             "session" where name == "web-session":
            service = "\(Self.prefix).app-\(store)"
            accessible = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
            synced = false
        case "recovery" where name.hasPrefix("recovery-sync-v1:") && name.utf8.count <= 512:
            // Earlier versions of the app use the same entry.
            service = "\(Self.prefix).recovery-sync"
            accessible = kSecAttrAccessibleAfterFirstUnlock
            synced = true
        case "recovery" where !name.isEmpty && name.utf8.count <= 512:
            service = "\(Self.prefix).app-recovery"
            accessible = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
            synced = false
        default:
            return nil
        }
    }

    private var query: [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecAttrSynchronizable as String: synced,
        ]
    }

    func read() throws -> String? {
        var query = query
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = item as? Data else { throw Failure.status(status) }
        return String(data: data, encoding: .utf8)
    }

    func write(_ value: String) throws {
        let data = Data(value.utf8)
        var status = SecItemUpdate(query as CFDictionary, [kSecValueData as String: data] as CFDictionary)
        if status == errSecItemNotFound {
            var item = query
            item[kSecValueData as String] = data
            item[kSecAttrAccessible as String] = accessible
            status = SecItemAdd(item as CFDictionary, nil)
        }
        guard status == errSecSuccess else { throw Failure.status(status) }
    }

    func delete() throws {
        let status = SecItemDelete(query as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { throw Failure.status(status) }
    }

    /// Entries outlive a deleted app. A new installation starts signed out, as its page has no data of the old one.
    @MainActor
    static func forgetPreviousInstallation(defaults: UserDefaults = .standard) {
        // Before the first unlock the defaults cannot be read, and every installation looks new.
        guard UIApplication.shared.isProtectedDataAvailable else { return }
        let key = "installed"
        guard !defaults.bool(forKey: key) else { return }
        for service in ["app-device", "app-session", "app-recovery"] {
            SecItemDelete([
                kSecClass as String: kSecClassGenericPassword,
                kSecAttrService as String: "\(prefix).\(service)",
                kSecAttrSynchronizable as String: false,
            ] as CFDictionary)
        }
        defaults.set(true, forKey: key)
    }
}
