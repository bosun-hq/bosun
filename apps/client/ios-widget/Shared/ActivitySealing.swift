import CryptoKit
import Foundation

func activityBase64(_ value: Data) -> String {
    value.base64EncodedString().replacingOccurrences(of: "+", with: "-")
        .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
}

func activityBase64(_ value: String) -> Data? {
    let encoded = value.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
    let padding = String(repeating: "=", count: (4 - encoded.utf8.count % 4) % 4)
    guard let decoded = Data(base64Encoded: encoded + padding), activityBase64(decoded) == value else { return nil }
    return decoded
}

enum ActivitySealing {
    static let lifetime = 300_000
    private static let localDomain = Data("bosun.activity.local.v0".utf8)
    private static let snapshotDomain = Data("bosun.activity.snapshot.v0".utf8)
    private static let localPrefix = "local."

    static func sealLocal(_ snapshot: ActivitySnapshot, credential: ActivityCredential, expires: Int) throws -> String {
        var state = snapshot
        state.recentCompletions = []
        state.onlineMachines = []
        state.activeRuns = nil
        state.terminalRun = nil
        let encoder = JSONEncoder()
        while true {
            let data = try encoder.encode(LocalState(expires: expires, counts: state.counts, snapshot: state))
            let sealed = localPrefix + activityBase64(try seal(data, credential: credential, domain: localDomain))
            // Leave room for the encoded static attributes in ActivityKit's combined limit.
            if try encoder.encode(BosunActivityAttributes.ContentState(sealed: sealed)).count <= 4_000 { return sealed }
            if let row = state.threads.lastIndex(where: { !$0.progress.isEmpty }) {
                state.threads[row].progress.removeAll()
            } else if let row = state.threads.lastIndex(where: { $0.currentStep != nil }) {
                state.threads[row].currentStep = nil
            } else if state.threads.popLast() != nil {
                state.overflow += 1
            } else {
                throw Failure.invalidRow
            }
        }
    }

    static func sealSnapshot(_ snapshot: ActivitySnapshot, credential: ActivityCredential) throws -> Data {
        try seal(JSONEncoder().encode(snapshot), credential: credential, domain: snapshotDomain)
    }

    static func openSnapshot(_ sealed: Data, credential: ActivityCredential) -> ActivitySnapshot? {
        guard let data = try? unseal(sealed, credential: credential, domain: snapshotDomain),
              let snapshot = try? JSONDecoder().decode(ActivitySnapshot.self, from: data), snapshot.valid else { return nil }
        return snapshot
    }

    private static func openLocal(_ sealed: String, credential: ActivityCredential) -> LocalState? {
        guard sealed.utf8.count <= 4_096, sealed.hasPrefix(localPrefix),
              let bytes = activityBase64(String(sealed.dropFirst(localPrefix.count))),
              let data = try? unseal(bytes, credential: credential, domain: localDomain) else { return nil }
        return try? JSONDecoder().decode(LocalState.self, from: data)
    }

    static func open(
        _ sealed: String, credential: ActivityCredential, now: Int,
        accept: (String, [String: ActivityKeychain.SeenRow]) -> Bool
    ) -> ActivityPresentation? {
        guard sealed.utf8.count <= 4_096, let recipient = credential.recipient else { return nil }
        if sealed.hasPrefix(localPrefix) {
            guard let local = openLocal(sealed, credential: credential),
                  local.expires > now, local.counts.valid else { return nil }
            if let snapshot = local.snapshot {
                guard snapshot.valid, snapshot.counts == local.counts else { return nil }
                return snapshot.presentation()
            }
            return ActivityPresentation(counts: local.counts, state: local.counts.activeState)
        }

        guard let bytes = activityBase64(sealed),
              [768, 1_536, 2_688].contains(bytes.count) else { return nil }
        let membership = credential.membership
        let key = activityBase64(recipient.publicKey.rawRepresentation)
        // All context strings are ASCII protocol identifiers, so this array encoding matches JCS.
        guard let context = try? JSONEncoder().encode(["bosun.activity.row.v0", membership.account, membership.device, key]),
              bytes[0] <= 1, (1...8).contains(bytes[1]) else { return nil }
        var presentation = ActivityPresentation(partial: bytes[0] == 1)
        var offset = 2
        var seen: [String: ActivityKeychain.SeenRow] = [:]
        var threads: [ActivityThread] = []
        for _ in 0..<bytes[1] {
            guard offset + 2 <= bytes.count else { return nil }
            let length = Int(bytes[offset]) * 256 + Int(bytes[offset + 1])
            offset += 2
            guard (125...1_050).contains(length), offset + length <= bytes.count else { return nil }
            let row = Data(bytes[offset..<offset + length])
            offset += length
            guard let state = openRow(row, context: context, in: membership, to: recipient, now: now),
                  seen[state.writer] == nil else { return nil }
            seen[state.writer] = .init(at: state.at, digest: Data(SHA256.hash(data: row)))
            presentation.counts.add(state.counts)
            presentation.reviewThread = presentation.reviewThread ?? state.rows.first(where: { $0.state == "approval" })?.thread
            let at = activityDate(state.at)
            if presentation.lastSync.map({ at > $0 }) != false { presentation.lastSync = at }
            threads += state.rows.map { ActivityThread(id: $0.thread, title: $0.title, state: ActivityState(rawValue: $0.state)!) }
        }
        guard bytes[offset...].allSatisfy({ $0 == 0 }), accept(key, seen) else { return nil }
        presentation.state = presentation.counts.activeState
        presentation.threads = Array((threads.filter { $0.state == .approval } + threads.filter { $0.state != .approval }).prefix(4))
        presentation.overflow = max(0, presentation.counts.running + presentation.counts.waiting - presentation.threads.count)
        return presentation
    }

    private static func deviceContext(_ membership: ActivityMembership, domain: Data) throws -> Data {
        let encoder = JSONEncoder()
        encoder.outputFormatting = .sortedKeys
        return domain + (try encoder.encode(membership))
    }

    private static func deviceKey(_ credential: ActivityCredential, domain: Data) throws -> SymmetricKey {
        guard let recipient = credential.recipient else { throw Failure.invalidRow }
        return HKDF<SHA256>.deriveKey(
            inputKeyMaterial: SymmetricKey(data: recipient.rawRepresentation), info: domain, outputByteCount: 32
        )
    }

    private static func seal(_ data: Data, credential: ActivityCredential, domain: Data) throws -> Data {
        try ChaChaPoly.seal(data, using: deviceKey(credential, domain: domain),
                            authenticating: deviceContext(credential.membership, domain: domain)).combined
    }

    private static func unseal(_ data: Data, credential: ActivityCredential, domain: Data) throws -> Data {
        try ChaChaPoly.open(ChaChaPoly.SealedBox(combined: data), using: deviceKey(credential, domain: domain),
                            authenticating: deviceContext(credential.membership, domain: domain))
    }

    private static func openRow(
        _ row: Data, context: Data, in membership: ActivityMembership,
        to recipient: Curve25519.KeyAgreement.PrivateKey, now: Int
    ) -> RowState? {
        let signed = row.dropLast(64)
        guard let ephemeral = try? Curve25519.KeyAgreement.PublicKey(rawRepresentation: signed.prefix(32)),
              let shared = try? recipient.sharedSecretFromKeyAgreement(with: ephemeral),
              let box = try? ChaChaPoly.SealedBox(combined: signed.dropFirst(32)) else { return nil }
        let secret = shared.hkdfDerivedSymmetricKey(using: SHA256.self, salt: Data(), sharedInfo: context, outputByteCount: 32)
        guard let plaintext = try? ChaChaPoly.open(box, using: secret, authenticating: context),
              let state = try? JSONDecoder().decode(RowState.self, from: plaintext),
              let publicKey = membership.writers[state.writer], let publicBytes = activityBase64(publicKey),
              let signer = try? Curve25519.Signing.PublicKey(rawRepresentation: publicBytes),
              state.at >= 0, state.at <= now + 30_000, state.expires > now, state.expires == state.at + lifetime,
              state.counts.valid else { return nil }
        var contextLength = UInt32(context.count).bigEndian
        let framed = Data(bytes: &contextLength, count: 4) + context + signed
        return signer.isValidSignature(row.suffix(64), for: framed) ? state : nil
    }

    private struct LocalState: Codable {
        let expires: Int
        let counts: ActivityCounts
        let snapshot: ActivitySnapshot?
    }

    private struct RowState: Decodable {
        let writer: String
        let at: Int
        let expires: Int
        let counts: ActivityCounts
        let rows: [DisplayRow]

        init(from decoder: Decoder) throws {
            var values = try decoder.unkeyedContainer()
            writer = try values.decode(String.self)
            at = try values.decode(Int.self)
            expires = try values.decode(Int.self)
            counts = try ActivityCounts(running: values.decode(Int.self), waiting: values.decode(Int.self), approvals: values.decode(Int.self))
            rows = try values.decode([DisplayRow].self)
            guard values.isAtEnd, rows.count <= 8, Set(rows.map(\.thread)).count == rows.count,
                  rows.filter({ $0.state == "running" }).count <= counts.running,
                  rows.filter({ $0.state != "running" }).count <= counts.waiting,
                  rows.filter({ $0.state == "approval" }).count <= counts.approvals else { throw Failure.invalidRow }
        }
    }

    private struct DisplayRow: Decodable {
        let state: String
        let thread: String
        let title: String

        init(from decoder: Decoder) throws {
            var values = try decoder.unkeyedContainer()
            state = try values.decode(String.self)
            thread = try values.decode(String.self)
            title = try values.decode(String.self)
            guard values.isAtEnd, ["running", "waiting", "approval"].contains(state),
                  (1...128).contains(thread.utf8.count), thread.utf8.allSatisfy({
                      (65...90).contains($0) || (97...122).contains($0) || (48...57).contains($0) || [46, 95, 58, 45].contains($0)
                  }),
                  title.utf8.count <= 80, !title.unicodeScalars.contains(where: {
                      $0.properties.generalCategory == .control || [0x061c, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e,
                          0x2066, 0x2067, 0x2068, 0x2069].contains($0.value)
                  }) else { throw Failure.invalidRow }
        }
    }

    private enum Failure: Error { case invalidRow }
}
