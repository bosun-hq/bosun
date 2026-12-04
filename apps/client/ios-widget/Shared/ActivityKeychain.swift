import CryptoKit
import Foundation
import Security

struct ActivityMembership: Codable, Equatable, Sendable {
    let account: String
    let device: String
    let writers: [String: String]

    var valid: Bool {
        Self.identifier(account, prefix: "acc_") && Self.identifier(device, prefix: "dev_")
            && writers.allSatisfy { Self.identifier($0.key, prefix: "dev_") && activityBase64($0.value)?.count == 32 }
    }

    private static func identifier(_ value: String, prefix: String) -> Bool {
        value.hasPrefix(prefix) && value.utf8.count == 30 && value.utf8.dropFirst(4).allSatisfy {
            (97...122).contains($0) || (50...55).contains($0)
        }
    }
}

struct ActivityCredential: Codable {
    let membership: ActivityMembership
    let privateKey: Data

    var recipient: Curve25519.KeyAgreement.PrivateKey? {
        try? Curve25519.KeyAgreement.PrivateKey(rawRepresentation: privateKey)
    }
}

enum ActivityKeychain {
    private static var accessGroup: String? {
        Bundle.main.object(forInfoDictionaryKey: "BosunActivityKeychainGroup") as? String
    }

    #if BOSUN_RELEASE_STORAGE
    private static let servicePrefix = "dev.bosun.activity"
    #else
    private static let servicePrefix = "dev.bosun.dev.activity"
    #endif
    private static let credentialService = servicePrefix + ".credential.v0"
    private static let replayService = servicePrefix + ".replay.v0"
    private static let snapshotService = servicePrefix + ".snapshot.v0"
    private static let privacyService = servicePrefix + ".privacy.v0"
    private static let lock = NSLock()

    static func credential() throws -> ActivityCredential? {
        guard let data = try read(service: credentialService, account: "current") else { return nil }
        return try JSONDecoder().decode(ActivityCredential.self, from: data)
    }

    static func configure(_ membership: ActivityMembership) throws -> ActivityCredential {
        guard membership.valid else { throw Failure.invalidMembership }
        let old = try credential()
        if let old,
           old.membership.account != membership.account || old.membership.device != membership.device {
            try clear()
        }
        let sameEnrollment = old?.membership.account == membership.account && old?.membership.device == membership.device
        let key = (sameEnrollment ? old?.recipient : nil) ?? Curve25519.KeyAgreement.PrivateKey()
        let next = ActivityCredential(membership: membership, privateKey: key.rawRepresentation)
        if old?.membership != membership || old?.privateKey != next.privateKey {
            try write(JSONEncoder().encode(next), service: credentialService, account: "current")
        }
        return next
    }

    static func clear() throws {
        try remove(service: credentialService, account: "current")
        try remove(service: replayService, account: nil)
        try remove(service: snapshotService, account: "current")
    }

    static func showsContent() -> Bool {
        (try? read(service: privacyService, account: "current")) == Data([1])
    }

    static func setShowsContent(_ value: Bool) throws -> Bool {
        let old = try read(service: privacyService, account: "current")
        let next = Data([value ? 1 : 0])
        guard old != next else { return false }
        try write(next, service: privacyService, account: "current")
        return true
    }

    static func snapshot() throws -> Data? {
        try read(service: snapshotService, account: "current")
    }

    static func storeSnapshot(_ sealed: Data) throws {
        try write(sealed, service: snapshotService, account: "current")
    }

    /// Check the current replay watermark without advancing it from the host process.
    static func canAccept(key: String, rows: [String: SeenRow]) -> Bool {
        guard let previous = try? replayRows(key: key) else { return false }
        return allows(rows, after: previous)
    }

    /// Accept a new row or redraw of the same row. Only the widget advances the production watermark.
    static func accept(key: String, rows: [String: SeenRow]) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        do {
            let previous = try replayRows(key: key)
            guard allows(rows, after: previous) else { return false }
            let updated = previous.merging(rows) { _, next in next }
            if updated != previous {
                try write(JSONEncoder().encode(updated), service: replayService, account: key)
            }
            return true
        } catch {
            return false
        }
    }

    private static func replayRows(key: String) throws -> [String: SeenRow] {
        guard let data = try read(service: replayService, account: key) else { return [:] }
        return try JSONDecoder().decode([String: SeenRow].self, from: data)
    }

    private static func allows(_ rows: [String: SeenRow], after previous: [String: SeenRow]) -> Bool {
        for (writer, next) in rows {
            if let old = previous[writer],
               next.at < old.at || (next.at == old.at && next.digest != old.digest) { return false }
        }
        return true
    }

    struct SeenRow: Codable, Equatable {
        let at: Int
        let digest: Data
    }

    private enum Failure: Error {
        case unavailable, invalidMembership, keychain(OSStatus)
    }

    private static func query(service: String, account: String?) throws -> [String: Any] {
        guard let accessGroup, !accessGroup.isEmpty else { throw Failure.unavailable }
        var query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccessGroup as String: accessGroup,
            kSecAttrSynchronizable as String: false,
        ]
        if let account { query[kSecAttrAccount as String] = account }
        return query
    }

    private static func read(service: String, account: String) throws -> Data? {
        var query = try query(service: service, account: account)
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        query[kSecReturnData as String] = true
        var value: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &value)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = value as? Data else { throw Failure.keychain(status) }
        return data
    }

    private static func write(_ data: Data, service: String, account: String) throws {
        var attributes = try query(service: service, account: account)
        let updates = [kSecValueData as String: data]
        let status = SecItemUpdate(attributes as CFDictionary, updates as CFDictionary)
        if status == errSecSuccess { return }
        guard status == errSecItemNotFound else { throw Failure.keychain(status) }
        attributes[kSecValueData as String] = data
        attributes[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        let added = SecItemAdd(attributes as CFDictionary, nil)
        guard added == errSecSuccess else { throw Failure.keychain(added) }
    }

    private static func remove(service: String, account: String?) throws {
        let status = SecItemDelete(try query(service: service, account: account) as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { throw Failure.keychain(status) }
    }
}
