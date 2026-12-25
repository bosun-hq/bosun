import Foundation
import UniformTypeIdentifiers
import WebKit

/// Answers the page's own requests from the app bundle. The page has no server.
final class PageAssets: NSObject, WKURLSchemeHandler {
    static let scheme = "bosun-app"
    /// WebKit gives a page with another scheme a secure context, which the page's cryptography needs, only on a
    /// name under `localhost`.
    static let host = "bosun.localhost"
    static let start = URL(string: "\(scheme)://\(host)/")!

    /// The same rules as in the desktop app. The page reaches the network only through the bridge.
    private static let policy = [
        "default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline'", "img-src 'self' data: blob:",
        "font-src 'self' data:", "connect-src 'self'", "frame-src 'self' blob: data:", "frame-ancestors 'none'",
        "base-uri 'self'", "object-src 'none'",
    ].joined(separator: "; ")

    private let root: URL

    init(root: URL = Bundle.main.resourceURL!.appendingPathComponent("web", isDirectory: true)) {
        self.root = root.standardizedFileURL
    }

    static func owns(_ url: URL?) -> Bool {
        url?.scheme == scheme && url?.host() == host
    }

    static func isPage(_ frame: WKFrameInfo) -> Bool {
        frame.isMainFrame && frame.securityOrigin.protocol == scheme && frame.securityOrigin.host == host
    }

    /// The file for a path. The app's own routes, such as `/thread/ID`, are all the same page.
    func file(for url: URL) -> URL? {
        guard Self.owns(url) else { return nil }
        let path = url.path(percentEncoded: false)
        let name = (path as NSString).pathExtension.isEmpty ? "index.html" : String(path.drop { $0 == "/" })
        let file = root.appendingPathComponent(name).standardizedFileURL
        return file.path.hasPrefix(root.path + "/") ? file : nil
    }

    func webView(_ webView: WKWebView, start task: any WKURLSchemeTask) {
        guard let url = task.request.url else { return }
        let file = file(for: url)
        let body = file.flatMap { try? Data(contentsOf: $0) }
        let type = file.flatMap { UTType(filenameExtension: $0.pathExtension)?.preferredMIMEType }
        let response = HTTPURLResponse(url: url, statusCode: body == nil ? 404 : 200, httpVersion: "HTTP/1.1", headerFields: [
            "Content-Type": Self.contentType(body == nil ? "text/plain" : type ?? "application/octet-stream"),
            "Content-Length": String(body?.count ?? 0),
            "Content-Security-Policy": Self.policy,
            "X-Content-Type-Options": "nosniff",
            "Referrer-Policy": "no-referrer",
            "Cache-Control": "no-store",
        ])!
        task.didReceive(response)
        task.didReceive(body ?? Data())
        task.didFinish()
    }

    func webView(_ webView: WKWebView, stop task: any WKURLSchemeTask) {}

    private static func contentType(_ type: String) -> String {
        type.hasPrefix("text/") || type.hasSuffix("json") || type.hasSuffix("svg+xml") ? "\(type); charset=utf-8" : type
    }
}
