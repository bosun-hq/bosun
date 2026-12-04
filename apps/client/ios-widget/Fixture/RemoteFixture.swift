// Synthetic local vectors exercise the remote format without Apple credentials or network traffic.
import ActivityKit
import CryptoKit
import Foundation

enum RemoteFixture {
    private static let account = "acc_aaaaaaaaaaaaaaaaaaaaaaaaaa"
    private static let device = "dev_bbbbbbbbbbbbbbbbbbbbbbbbbb"
    private static let writer = "dev_cccccccccccccccccccccccccc"

    @MainActor static func verifyAndStart() async throws {
        let signer = Curve25519.Signing.PrivateKey()
        let membership = ActivityMembership(account: account, device: device, writers: [
            writer: activityBase64(signer.publicKey.rawRepresentation),
        ])
        let controller = ActivityController.shared
        try await controller.reset()
        try await controller.configure(membership)
        guard let credential = try ActivityKeychain.credential(), let publicKey = credential.recipient?.publicKey else {
            throw Failure.verification
        }
        let now = activityTimestamp()
        let newest = try encode(at: now, writer: writer, for: publicKey, signedBy: signer, partial: true)
        let previous = try encode(at: now - 1, writer: writer, for: publicKey, signedBy: signer)
        let expired = try encode(at: now - 300_000, writer: writer, for: publicKey, signedBy: signer)
        let forged = try encode(at: now, writer: writer, for: publicKey, signedBy: Curve25519.Signing.PrivateKey())
        let wrongRecipient = try encode(at: now, writer: writer, for: Curve25519.KeyAgreement.PrivateKey().publicKey, signedBy: signer)
        let wrongAccount = try encode(at: now, writer: writer, for: publicKey, signedBy: signer, account: "acc_zzzzzzzzzzzzzzzzzzzzzzzzzz")
        var corruptPadding = activityBase64(newest)!
        corruptPadding[corruptPadding.count - 1] = 1

        func open(_ sealed: String) -> ActivityPresentation? {
            ActivitySealing.open(sealed, credential: credential, now: now, accept: ActivityKeychain.accept)
        }
        func check(_ sealed: String) -> ActivityPresentation? {
            ActivitySealing.open(sealed, credential: credential, now: now, accept: ActivityKeychain.canAccept)
        }
        // The host can verify a newer row without consuming it or blocking a widget redraw.
        guard check(newest) != nil, open(previous) != nil,
              let verified = open(newest), verified.counts == .init(running: 3, waiting: 2, approvals: 1),
              verified.reviewThread == "thr_fixture", verified.partial,
              check(newest) != nil, check(previous) == nil, open(newest) != nil,
              open(previous) == nil, open(expired) == nil, open(forged) == nil,
              open(wrongRecipient) == nil, open(wrongAccount) == nil,
              open(activityBase64(corruptPadding)) == nil, open(newest + "=") == nil
        else { throw Failure.verification }

        let local = ActivitySnapshot(counts: .init(running: 1), state: .running, threads: [], overflow: 0,
                                     recentCompletions: [], onlineMachines: [], lastSync: now)
        try await controller.publish(local)
        guard Activity<BosunActivityAttributes>.activities.contains(where: { $0.content.state.sealed.hasPrefix("local.") })
        else { throw Failure.verification }
        let remote = try Activity.request(
            attributes: BosunActivityAttributes(), content: .init(state: .init(sealed: newest), staleDate: .now.addingTimeInterval(240)),
            pushType: nil
        )
        try await controller.publish(local)
        let active = Activity<BosunActivityAttributes>.activities.filter { $0.activityState == .active || $0.activityState == .stale }
        guard active.map(\.id) == [remote.id], remote.content.state.sealed == newest else { throw Failure.verification }
    }

    private static func encode(
        at: Int, writer: String, for recipient: Curve25519.KeyAgreement.PublicKey,
        signedBy signer: Curve25519.Signing.PrivateKey, partial: Bool = false, account: String = RemoteFixture.account
    ) throws -> String {
        let context = try JSONSerialization.data(withJSONObject: [
            "bosun.activity.row.v0", account, device, activityBase64(recipient.rawRepresentation),
        ])
        let plaintext = try JSONSerialization.data(withJSONObject: [
            writer, at, at + 300_000, 3, 2, 1, [["approval", "thr_fixture", "Fixture title"]],
        ])
        let ephemeral = Curve25519.KeyAgreement.PrivateKey()
        let key = try ephemeral.sharedSecretFromKeyAgreement(with: recipient)
            .hkdfDerivedSymmetricKey(using: SHA256.self, salt: Data(), sharedInfo: context, outputByteCount: 32)
        let bytes = ephemeral.publicKey.rawRepresentation + (try ChaChaPoly.seal(plaintext, using: key, authenticating: context)).combined
        let length = context.count
        let prefix = Data([UInt8(length >> 24), UInt8(length >> 16), UInt8(length >> 8), UInt8(length & 255)])
        let row = bytes + (try signer.signature(for: prefix + context + bytes))
        var bundle = Data([partial ? 1 : 0, 1, UInt8(row.count >> 8), UInt8(row.count & 255)])
        bundle.append(row)
        bundle.append(Data(repeating: 0, count: 768 - bundle.count))
        return activityBase64(bundle)
    }

    private enum Failure: Error { case verification }
}
