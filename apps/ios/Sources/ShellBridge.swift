import UIKit
import WebKit

/// Answers the calls of `packages/client-core/src/mobile/shell.ts`. It listens only to the packaged page's main
/// frame. Errors name what failed and never contain a secret.
@MainActor
final class ShellBridge: NSObject, WKScriptMessageHandler {
    static let channel = "bosunShell"

    private enum Failure: Error { case unknownMethod, invalidParameters }

    private unowned let page: PageViewController
    private lazy var network = ShellNetwork { [weak self] event, fields in self?.emit(event, fields) }
    /// Whether the page is there to receive events.
    private var started = false

    init(page: PageViewController) {
        self.page = page
        super.init()
        PushRegistration.shared.changed = { [weak self] in self?.emit("push.changed") }
    }

    func reset() {
        started = false
        network.reset()
    }

    func dropSockets() {
        network.dropSockets()
    }

    @discardableResult
    func emit(_ event: String, _ fields: [String: Any] = [:]) -> Bool {
        guard started else { return false }
        send(fields.merging(["event": event]) { _, name in name })
        return true
    }

    private func send(_ message: [String: Any]) {
        guard let json = try? JSONSerialization.data(withJSONObject: message),
              let literal = try? JSONEncoder().encode(String(decoding: json, as: UTF8.self)) else { return }
        page.webView.evaluateJavaScript("window.__bosunShellReceive?.(\(String(decoding: literal, as: UTF8.self)))")
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.webView === page.webView, PageAssets.isPage(message.frameInfo),
              let text = message.body as? String,
              let call = try? JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any],
              let id = call["id"] as? Int, let method = call["method"] as? String,
              let parameters = call["params"] as? [String: Any] else { return }
        Task {
            do {
                let result = try await answer(method, Parameters(parameters))
                send(["id": id, "ok": true, "result": result ?? NSNull()])
            } catch {
                let code = if case Failure.unknownMethod = error { "unknown_method" } else { "failed" }
                send(["id": id, "ok": false, "code": code, "error": "\(method) failed"])
            }
        }
    }

    private struct Parameters {
        private let values: [String: Any]

        init(_ values: [String: Any]) {
            self.values = values
        }

        func get<Value>(_ name: String, as type: Value.Type = Value.self) throws -> Value {
            guard let value = values[name] as? Value else { throw Failure.invalidParameters }
            return value
        }

        func url(_ name: String) throws -> URL {
            guard let url = URL(string: try get(name)) else { throw Failure.invalidParameters }
            return url
        }

        func data(_ name: String) throws -> Data {
            guard let data = Data(base64Encoded: try get(name, as: String.self)) else { throw Failure.invalidParameters }
            return data
        }
    }

    private func answer(_ method: String, _ parameters: Parameters) async throws -> Any? {
        switch method {
        case "app.start":
            // A page that starts again knows nothing of the requests before.
            reset()
            started = true
            let info = Bundle.main.infoDictionary
            return [
                "version": info?["CFBundleShortVersionString"] as? String ?? "",
                "build": info?["CFBundleVersion"] as? String ?? "",
                "launchUrl": page.takeLaunchLink()?.absoluteString ?? NSNull(),
            ] as [String: Any]
        case "app.theme":
            page.setTheme(try parameters.get("preference"))
        case "secret.get":
            return try secret(parameters).read()
        case "secret.set":
            try secret(parameters).write(try parameters.get("value"))
        case "secret.delete":
            try secret(parameters).delete()
        case "http.start":
            let headers: [[String]] = try parameters.get("headers")
            try network.start(.init(
                key: parameters.get("request"), url: parameters.url("url"), method: parameters.get("method"),
                headers: headers.compactMap { $0.count == 2 ? ($0[0], $0[1]) : nil },
                credentials: parameters.get("credentials"), redirect: parameters.get("redirect")
            ), hasBody: parameters.get("hasBody"))
        case "http.write":
            try network.write(parameters.get("request"), parameters.data("data"), end: parameters.get("end"))
        case "http.abort":
            network.abort(try parameters.get("request"))
        case "ws.open":
            try network.openSocket(parameters.get("socket"), parameters.url("url"))
        case "ws.send":
            network.sendSocket(try parameters.get("socket"), try parameters.get("data"))
        case "ws.close":
            network.closeSocket(try parameters.get("socket"), code: try parameters.get("code"), reason: try parameters.get("reason"))
        case "browser.open":
            let url = try parameters.url("url")
            guard url.scheme == "https" else { throw Failure.invalidParameters }
            page.openBrowser(url)
        case "browser.close":
            page.closeBrowser()
        case "share.file":
            try share(parameters.get("name"), parameters.data("data"))
        case "push.state":
            return ["permission": await PushRegistration.shared.permission()]
        case "push.request":
            return ["permission": await PushRegistration.shared.request()]
        case "push.token":
            return await PushRegistration.shared.currentToken()
        case "push.clear":
            PushRegistration.shared.clear()
        default:
            throw Failure.unknownMethod
        }
        return nil
    }

    private func secret(_ parameters: Parameters) throws -> Keychain {
        guard let entry = Keychain(store: try parameters.get("store"), name: try parameters.get("name")) else {
            throw Keychain.Failure.unknownEntry
        }
        return entry
    }

    private func share(_ name: String, _ data: Data) throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let plain = name.components(separatedBy: CharacterSet(charactersIn: "/\\:").union(.controlCharacters)).joined(separator: " ")
        let file = directory.appendingPathComponent(plain.hasPrefix(".") || plain.isEmpty ? "file\(plain)" : plain)
        try data.write(to: file, options: .completeFileProtection)
        page.share(file) { try? FileManager.default.removeItem(at: directory) }
    }
}
