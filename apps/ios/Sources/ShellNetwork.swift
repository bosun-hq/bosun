import Foundation

/// HTTPS requests and secure WebSockets for the page.
@MainActor
final class ShellNetwork: NSObject {
    enum Failure: Error { case insecure, unknownRedirect }

    struct Request {
        let key: String
        let url: URL
        let method: String
        let headers: [(String, String)]
        let credentials: Bool
        let redirect: String
    }

    private struct Transfer {
        let key: String
        let redirect: String
    }

    @MainActor
    private final class Socket {
        let key: String
        let task: URLSessionWebSocketTask
        var ping: Task<Void, Never>?

        init(key: String, task: URLSessionWebSocketTask) {
            self.key = key
            self.task = task
        }
    }

    private static let abnormalClose = 1006
    private static let pingInterval: Duration = .seconds(20)
    private static let maximumMessage = 16 * 1024 * 1024

    private let emit: (String, [String: Any]) -> Void
    private var uploads: [String: (request: Request, body: Data)] = [:]
    private var transfers: [Int: Transfer] = [:]
    private var tasks: [String: URLSessionDataTask] = [:]
    private var sockets: [String: Socket] = [:]

    private lazy var http: URLSession = {
        let configuration = URLSessionConfiguration.default
        configuration.urlCache = nil
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        // Where the session cookie is kept. The page cannot read it.
        configuration.httpCookieStorage = .shared
        configuration.httpCookieAcceptPolicy = .always
        configuration.urlCredentialStorage = nil
        return URLSession(configuration: configuration, delegate: self, delegateQueue: .main)
    }()
    private lazy var live: URLSession = {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpShouldSetCookies = false
        return URLSession(configuration: configuration, delegate: self, delegateQueue: .main)
    }()

    init(emit: @escaping (String, [String: Any]) -> Void) {
        self.emit = emit
    }

    nonisolated private static func isSecure(_ url: URL?) -> Bool {
        #if DEBUG
        if let host = url?.host(), ["127.0.0.1", "localhost"].contains(host) { return true }
        #endif
        return url?.scheme == "https" || url?.scheme == "wss"
    }

    static var usesTestServer: Bool {
        #if DEBUG
        ProcessInfo.processInfo.environment["BOSUN_TEST_SERVER"] != nil
        #else
        false
        #endif
    }

    /// In a debug build, the address on the test server that stands for the service's address.
    static func destination(_ url: URL) -> URL {
        #if DEBUG
        if let server = ProcessInfo.processInfo.environment["BOSUN_TEST_SERVER"].flatMap({ URL(string: "http://\($0)") }),
           var parts = URLComponents(url: url, resolvingAgainstBaseURL: true) {
            parts.scheme = url.scheme == "wss" || url.scheme == "ws" ? "ws" : "http"
            parts.host = server.host()
            parts.port = server.port
            return parts.url ?? url
        }
        #endif
        return url
    }

    // MARK: - HTTP

    func start(_ request: Request, hasBody: Bool) throws {
        guard Self.isSecure(request.url) else { throw Failure.insecure }
        guard ["follow", "error", "manual"].contains(request.redirect) else { throw Failure.unknownRedirect }
        if hasBody {
            uploads[request.key] = (request, Data())
        } else {
            resume(request, body: nil)
        }
    }

    func write(_ key: String, _ data: Data, end: Bool) {
        guard uploads[key] != nil else { return }
        uploads[key]!.body.append(data)
        guard end, let upload = uploads.removeValue(forKey: key) else { return }
        resume(upload.request, body: upload.body)
    }

    func abort(_ key: String) {
        uploads[key] = nil
        if let task = tasks.removeValue(forKey: key) {
            transfers[task.taskIdentifier] = nil
            task.cancel()
        }
    }

    private func resume(_ request: Request, body: Data?) {
        var native = URLRequest(url: Self.destination(request.url))
        native.httpMethod = request.method
        native.httpBody = body
        native.httpShouldHandleCookies = request.credentials
        for (name, value) in request.headers { native.addValue(value, forHTTPHeaderField: name) }
        if request.credentials { native.setValue(Self.origin(of: Self.destination(request.url)), forHTTPHeaderField: "Origin") }
        let task = http.dataTask(with: native)
        transfers[task.taskIdentifier] = Transfer(key: request.key, redirect: request.redirect)
        tasks[request.key] = task
        task.resume()
    }

    /// The account service accepts the session cookie only from its own origin.
    nonisolated private static func origin(of url: URL) -> String {
        "\(url.scheme ?? "https")://\(url.host() ?? "")" + (url.port.map { ":\($0)" } ?? "")
    }

    private func finish(_ task: URLSessionTask, failed: Bool) {
        // An aborted request is gone already, and the page no longer waits for it.
        guard let transfer = transfers.removeValue(forKey: task.taskIdentifier) else { return }
        tasks[transfer.key] = nil
        emit(failed ? "http.error" : "http.end", ["request": transfer.key])
    }

    // MARK: - WebSocket

    func openSocket(_ key: String, _ url: URL) throws {
        guard Self.isSecure(url) else { throw Failure.insecure }
        let task = live.webSocketTask(with: Self.destination(url))
        task.maximumMessageSize = Self.maximumMessage
        let socket = Socket(key: key, task: task)
        sockets[key] = socket
        task.resume()
        receive(from: socket)
    }

    private func receive(from socket: Socket) {
        socket.task.receive { [weak self] result in
            Task { @MainActor in
                guard let self, self.sockets[socket.key] === socket else { return }
                switch result {
                case let .success(.string(text)):
                    self.emit("ws.message", ["socket": socket.key, "data": text])
                    self.receive(from: socket)
                case .success:
                    // The relay sends only text.
                    self.receive(from: socket)
                case .failure:
                    self.failed(socket)
                }
            }
        }
    }

    func sendSocket(_ key: String, _ data: String) {
        guard let socket = sockets[key] else { return }
        socket.task.send(.string(data)) { [weak self] error in
            guard error != nil else { return }
            Task { @MainActor in self?.failed(socket) }
        }
    }

    func closeSocket(_ key: String, code: Int, reason: String) {
        guard let socket = sockets[key] else { return }
        let native = URLSessionWebSocketTask.CloseCode(rawValue: code) ?? .normalClosure
        socket.task.cancel(with: native, reason: Data(reason.utf8))
        closed(socket, code: code, reason: reason)
    }

    /// Ends connections that iOS most likely cut while the app was away, so that the page connects again now.
    func dropSockets() {
        for socket in sockets.values { failed(socket) }
    }

    private func failed(_ socket: Socket) {
        // A close frame from the server also fails the pending receive.
        let code = socket.task.closeCode
        socket.task.cancel()
        let reason = socket.task.closeReason.map { String(decoding: $0, as: UTF8.self) } ?? ""
        closed(socket, code: code == .invalid ? Self.abnormalClose : code.rawValue, reason: reason)
    }

    private func closed(_ socket: Socket, code: Int, reason: String) {
        socket.ping?.cancel()
        guard sockets[socket.key] === socket else { return }
        sockets[socket.key] = nil
        emit("ws.close", ["socket": socket.key, "code": code, "reason": reason])
    }

    private func opened(_ task: URLSessionWebSocketTask) {
        guard let socket = sockets.values.first(where: { $0.task === task }) else { return }
        emit("ws.open", ["socket": socket.key])
        socket.ping = Task { [weak self] in
            while true {
                try? await Task.sleep(for: Self.pingInterval)
                guard !Task.isCancelled else { return }
                task.sendPing { error in
                    guard error != nil else { return }
                    Task { @MainActor in self?.failed(socket) }
                }
            }
        }
    }

    func reset() {
        uploads = [:]
        transfers = [:]
        for task in tasks.values { task.cancel() }
        tasks = [:]
        for socket in sockets.values {
            socket.ping?.cancel()
            socket.task.cancel()
        }
        sockets = [:]
    }
}

// The sessions deliver on the main queue.
extension ShellNetwork: URLSessionDataDelegate, URLSessionWebSocketDelegate {
    nonisolated func urlSession(
        _ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void
    ) {
        MainActor.assumeIsolated {
            let transfer = transfers[task.taskIdentifier]
            if transfer?.redirect == "error" {
                task.cancel()
                completionHandler(nil)
                return
            }
            guard transfer?.redirect == "follow", Self.isSecure(request.url) else { return completionHandler(nil) }
            completionHandler(request)
        }
    }

    nonisolated func urlSession(
        _ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
        completionHandler: @escaping @Sendable (URLSession.ResponseDisposition) -> Void
    ) {
        MainActor.assumeIsolated {
            guard let transfer = transfers[dataTask.taskIdentifier], let response = response as? HTTPURLResponse else {
                return completionHandler(.cancel)
            }
            // The body arrives decoded, so these describe something the page does not get.
            let decoded = response.value(forHTTPHeaderField: "Content-Encoding") != nil
            let hidden: Set<String> = decoded ? ["set-cookie", "content-encoding", "content-length"] : ["set-cookie"]
            let headers = response.allHeaderFields.compactMap { name, value -> [String]? in
                guard let name = name as? String, !hidden.contains(name.lowercased()) else { return nil }
                return [name, "\(value)"]
            }
            emit("http.response", ["request": transfer.key, "status": response.statusCode, "headers": headers])
            completionHandler(.allow)
        }
    }

    nonisolated func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        MainActor.assumeIsolated {
            guard let transfer = transfers[dataTask.taskIdentifier] else { return }
            emit("http.data", ["request": transfer.key, "data": data.base64EncodedString()])
        }
    }

    nonisolated func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: (any Error)?) {
        MainActor.assumeIsolated {
            if let socket = sockets.values.first(where: { $0.task === task }) {
                failed(socket)
            } else {
                finish(task, failed: error != nil)
            }
        }
    }

    nonisolated func urlSession(
        _ session: URLSession, webSocketTask: URLSessionWebSocketTask, didOpenWithProtocol protocol: String?
    ) {
        MainActor.assumeIsolated { opened(webSocketTask) }
    }
}
