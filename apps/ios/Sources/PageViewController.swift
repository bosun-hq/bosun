import AuthenticationServices
import UIKit
import WebKit

/// Shows the packaged `apps/web` page and connects it to iOS.
final class PageViewController: UIViewController {
    private static let styleKey = "theme"
    /// iOS has usually cut the connections of an app that was away for this long.
    private static let staleConnection: TimeInterval = 30

    static var savedStyle: UIUserInterfaceStyle {
        UIUserInterfaceStyle(rawValue: UserDefaults.standard.integer(forKey: styleKey)) ?? .unspecified
    }

    let webView: WKWebView
    private lazy var bridge = ShellBridge(page: self)
    private var launchLink: URL?
    private var hiddenSince: Date?
    private var signInSession: ASWebAuthenticationSession?

    init(launchLink: URL? = nil) {
        self.launchLink = launchLink
        let configuration = WKWebViewConfiguration()
        configuration.setURLSchemeHandler(PageAssets(), forURLScheme: PageAssets.scheme)
        configuration.websiteDataStore = .default()
        configuration.allowsInlineMediaPlayback = true
        configuration.dataDetectorTypes = []
        webView = WKWebView(frame: .zero, configuration: configuration)
        super.init(nibName: nil, bundle: nil)
        webView.configuration.userContentController.add(WeakMessageHandler(bridge), name: ShellBridge.channel)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = UIColor(named: "Page")
        webView.isOpaque = false
        webView.backgroundColor = .clear
        webView.underPageBackgroundColor = UIColor(named: "Page")
        webView.navigationDelegate = self
        webView.uiDelegate = self
        // The page lays itself out around the safe areas, and has its own scrolling panes.
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        webView.scrollView.bounces = false
        webView.allowsLinkPreview = false
        #if DEBUG
        webView.isInspectable = true
        #endif

        view.addSubview(webView)
        webView.translatesAutoresizingMaskIntoConstraints = false
        // The page gets shorter while the keyboard is open, so the text field stays above it.
        view.keyboardLayoutGuide.usesBottomSafeArea = false
        NSLayoutConstraint.activate([
            webView.topAnchor.constraint(equalTo: view.topAnchor),
            webView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            webView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            webView.bottomAnchor.constraint(equalTo: view.keyboardLayoutGuide.topAnchor),
        ])
        webView.load(URLRequest(url: PageAssets.start))
    }

    // MARK: - From iOS to the page

    func open(link: URL) {
        if !bridge.emit("app.link", ["url": link.absoluteString]) { launchLink = link }
    }

    func willEnterForeground() {
        if let hiddenSince, Date().timeIntervalSince(hiddenSince) > Self.staleConnection { bridge.dropSockets() }
        hiddenSince = nil
        bridge.emit("app.foreground")
    }

    func didEnterBackground() {
        hiddenSince = Date()
    }

    // MARK: - From the page to iOS

    func takeLaunchLink() -> URL? {
        defer { launchLink = nil }
        return launchLink
    }

    func setTheme(_ preference: String) {
        let style: UIUserInterfaceStyle = switch preference {
        case "light": .light
        case "dark": .dark
        default: .unspecified
        }
        UserDefaults.standard.set(style.rawValue, forKey: Self.styleKey)
        view.window?.overrideUserInterfaceStyle = style
    }

    /// Runs a sign-in in the system's own authentication sheet, which the app cannot read, as identity providers
    /// require. iOS hands the service's `bosun:` link to this session only and closes the sheet. Returns that link,
    /// or nothing when the person closed the sheet.
    func signIn(_ url: URL) async throws -> URL? {
        guard signInSession == nil else { throw ASWebAuthenticationSessionError(.presentationContextInvalid) }
        defer { signInSession = nil }
        return try await withCheckedThrowingContinuation { continuation in
            let session = ASWebAuthenticationSession(url: ShellNetwork.destination(url), callbackURLScheme: "bosun") { @Sendable link, error in
                if let link {
                    continuation.resume(returning: link)
                } else if (error as? ASWebAuthenticationSessionError)?.code == .canceledLogin {
                    continuation.resume(returning: nil)
                } else {
                    continuation.resume(throwing: error ?? ASWebAuthenticationSessionError(.canceledLogin))
                }
            }
            session.presentationContextProvider = self
            // With Safari's cookies the person is often signed in to the provider already. iOS asks once before it
            // shares them, and nothing can answer that question in a test.
            session.prefersEphemeralWebBrowserSession = ShellNetwork.usesTestServer
            signInSession = session
            session.start()
        }
    }

    func share(_ file: URL, done: @escaping () -> Void) {
        let sheet = UIActivityViewController(activityItems: [file], applicationActivities: nil)
        sheet.completionWithItemsHandler = { _, _, _, _ in done() }
        present(sheet, animated: true)
    }

    private func openOutside(_ url: URL?) {
        guard let url, ["https", "http", "mailto"].contains(url.scheme) else { return }
        UIApplication.shared.open(url)
    }
}

extension PageViewController: ASWebAuthenticationPresentationContextProviding {
    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        view.window ?? ASPresentationAnchor()
    }
}

extension PageViewController: WKNavigationDelegate, WKUIDelegate {
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
        let url = action.request.url
        if action.targetFrame?.isMainFrame == true, PageAssets.owns(url) { return .allow }
        // Previews are frames without a network address, or the empty page for an artifact. They never get the page's own
        // address or a site.
        if action.targetFrame?.isMainFrame == false, url == PageAssets.artifactFrame || ["about", "blob", "data"].contains(url?.scheme) { return .allow }
        if action.navigationType == .linkActivated { openOutside(url) }
        return .cancel
    }

    func webView(
        _ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
        for action: WKNavigationAction, windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        // A preview may open a site only when the person taps a link in it.
        if PageAssets.isPage(action.sourceFrame) || action.navigationType == .linkActivated { openOutside(action.request.url) }
        return nil
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        bridge.reset()
        webView.load(URLRequest(url: PageAssets.start))
    }

    func webView(
        _ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin,
        initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType
    ) async -> WKPermissionDecision {
        // Voice input records in the page. iOS asks the person as well, the first time. A preview gets nothing.
        PageAssets.isPage(frame) && type == .microphone ? .grant : .deny
    }
}

/// The web view keeps its message handlers alive, and they would keep the web view alive.
private final class WeakMessageHandler: NSObject, WKScriptMessageHandler {
    private weak var target: (any WKScriptMessageHandler)?

    init(_ target: any WKScriptMessageHandler) {
        self.target = target
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        target?.userContentController(controller, didReceive: message)
    }
}
