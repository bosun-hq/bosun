import Foundation

private enum ActivityCommand: Decodable, Sendable {
    case configure(ActivityMembership)
    case publish(ActivitySnapshot)
    case privacy(Bool)
    case tokens
    case notificationToken
    case reset

    init(from decoder: Decoder) throws {
        let value = try decoder.container(keyedBy: Field.self)
        switch try value.decode(String.self, forKey: .command) {
        case "configure": self = .configure(try value.decode(ActivityMembership.self, forKey: .value))
        case "publish": self = .publish(try value.decode(ActivitySnapshot.self, forKey: .value))
        case "privacy": self = .privacy(try value.decode(Bool.self, forKey: .value))
        case "tokens": self = .tokens
        case "notificationToken": self = .notificationToken
        case "reset": self = .reset
        default: throw DecodingError.dataCorruptedError(forKey: .command, in: value, debugDescription: "Unknown activity command")
        }
    }

    private enum Field: String, CodingKey { case command, value }
}

typealias ActivityReply = @Sendable @convention(c) (UInt, Int32, UnsafePointer<UInt8>?, Int) -> Void

@_cdecl("bosun_live_activity_command")
func bosunLiveActivityCommand(_ bytes: UnsafePointer<UInt8>, _ length: Int, _ id: UInt, _ reply: ActivityReply) {
    guard (1...262_144).contains(length),
          let command = try? JSONDecoder().decode(ActivityCommand.self, from: Data(bytes: bytes, count: length)) else {
        reply(id, 1, nil, 0)
        return
    }
    Task { @MainActor in
        let controller = ActivityController.shared
        controller.enqueue {
            do {
                let result: Data
                switch command {
                case let .configure(value): try await controller.configure(value); result = Data("null".utf8)
                case let .publish(value): try await controller.publish(value); result = Data("null".utf8)
                case let .privacy(value): try await controller.setPrivacy(value); result = Data("null".utf8)
                case .tokens: result = try JSONEncoder().encode(controller.tokens())
                case .notificationToken: result = try JSONEncoder().encode(await controller.notificationToken())
                case .reset: try await controller.reset(); result = Data("null".utf8)
                }
                result.withUnsafeBytes { reply(id, 0, $0.bindMemory(to: UInt8.self).baseAddress, $0.count) }
            } catch {
                reply(id, 1, nil, 0)
            }
        }
    }
}
