import WebKit
import XCTest
@testable import Bosun

/// Runs against the real page in the app's own web view.
@MainActor
final class PageTests: XCTestCase {
    private var page: PageViewController {
        get throws {
            let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first
            return try XCTUnwrap(scene?.windows.first?.rootViewController as? PageViewController)
        }
    }

    /// Runs a script in the page. `call` sends one request to the shell and waits for its answer.
    private func evaluate(_ body: String, _ arguments: [String: Any] = [:]) async throws -> Any? {
        let webView = try page.webView
        for _ in 0..<100 where (try? await webView.evaluateJavaScript("typeof window.__bosunShellReceive")) as? String != "function" {
            try await Task.sleep(for: .milliseconds(100))
        }
        let prelude = """
        if (!window.bosunTest) {
          const receive = window.__bosunShellReceive;
          const test = window.bosunTest = { next: 1e9, calls: new Map(), events: [] };
          window.__bosunShellReceive = text => {
            const message = JSON.parse(text);
            if (test.calls.has(message.id)) test.calls.get(message.id)(message);
            else { if (message.event) test.events.push(message); receive(text); }
          };
        }
        const call = (method, params = {}) => new Promise((resolve, reject) => {
          const id = bosunTest.next++;
          bosunTest.calls.set(id, resolve);
          // The first sign-in sheet starts Safari's service, which has taken over a minute on a busy test machine.
          setTimeout(() => reject(new Error("No answer: " + method)), 240_000);
          webkit.messageHandlers.bosunShell.postMessage(JSON.stringify({ id, method, params }));
        });
        const event = async match => {
          for (let i = 0; i < 600; i++) {
            const found = bosunTest.events.find(match);
            if (found) return found;
            await new Promise(resolve => setTimeout(resolve, 50));
          }
          throw new Error("No such event: " + JSON.stringify(bosunTest.events));
        };

        """
        return try await webView.callAsyncJavaScript(prelude + body, arguments: arguments, contentWorld: .page)
    }

    func testThePageHasWhatItsCryptographyAndStorageNeed() async throws {
        let result = try await evaluate("""
        const digest = await crypto.subtle.digest("SHA-256", new Uint8Array([1]));
        const database = await new Promise((resolve, reject) => {
          const request = indexedDB.open("bosun-test", 1);
          request.onsuccess = () => resolve(request.result.name);
          request.onerror = () => reject(request.error);
        });
        return [location.origin, isSecureContext, digest.byteLength, database, "serviceWorker" in navigator].join(" ");
        """)
        XCTAssertEqual(result as? String, "bosun-app://bosun.localhost true 32 bosun-test false")
    }

    func testThePageCannotLoadAnythingByItself() async throws {
        let result = try await evaluate("""
        const blocked = await fetch("https://example.com/").then(() => "loaded", () => "blocked");
        window.leaked = false;
        const script = document.createElement("script");
        script.textContent = "window.leaked = true";
        document.body.append(script);
        return [blocked, window.leaked].join(" ");
        """)
        XCTAssertEqual(result as? String, "blocked false")
    }

    func testVoiceInputStartsItsWorkerAndItsAudioThread() async throws {
        let result = try await evaluate("""
        const entry = document.querySelector("script[type=module]").src;
        const code = await (await fetch(entry)).text();
        const asset = name => new URL(code.match(new RegExp(name + "-[\\\\w-]+\\\\.js"))[0], entry).href;
        await new OfflineAudioContext(1, 1, 48000).audioWorklet.addModule(asset("microphone-worklet"));
        await WebAssembly.compile(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
        const worker = new Worker(asset("worker"), { type: "module" });
        const answer = await new Promise((resolve, reject) => {
          worker.onmessage = event => resolve(event.data);
          worker.onerror = () => reject(new Error("The worker did not start"));
          worker.postMessage({ type: "start", id: 1, choice: "zh", host: null });
        });
        worker.terminate();
        return [answer.type, answer.message].join(" ");
        """)
        // It got as far as looking for the models, which are not downloaded.
        XCTAssertEqual(result as? String, "failed silero_vad.onnx.gz is missing")
    }

    func testAPreviewHasNoBridgeAndNoAccessToThePage() async throws {
        let result = try await evaluate("""
        // On a busy test machine WebKit has cancelled this load (-999), and then the frame never reports one.
        for (let attempt = 0; attempt < 3; attempt++) {
          const frame = document.createElement("iframe");
          frame.sandbox = "allow-scripts";
          frame.srcdoc = "<p>preview</p>";
          const loaded = await new Promise(resolve => {
            frame.onload = () => resolve(true);
            setTimeout(resolve, 60_000, false);
            document.body.append(frame);
          });
          const reachable = frame.contentDocument !== null;
          frame.remove();
          if (loaded) return reachable;
        }
        throw new Error("The preview did not load");
        """)
        XCTAssertEqual(result as? Bool, false)
    }

    func testSecretsAreKeptOnlyUnderKnownNames() async throws {
        let result = try await evaluate("""
        const entry = { store: "recovery", name: "test-entry" };
        const answers = [
          await call("secret.get", entry),
          await call("secret.set", { ...entry, value: "ä secret" }),
          await call("secret.get", entry),
          await call("secret.delete", entry),
          await call("secret.get", entry),
          await call("secret.get", { store: "device", name: "something-else" }),
          await call("no.such.method"),
        ];
        return JSON.stringify(answers.map(answer => answer.ok ? answer.result : answer.code));
        """)
        XCTAssertEqual(result as? String, #"[null,null,"ä secret",null,null,"failed","unknown_method"]"#)
    }

    func testAssetsStayInsideThePackage() throws {
        let assets = PageAssets()
        func file(_ path: String) -> String? { assets.file(for: URL(string: "bosun-app://bosun.localhost\(path)")!)?.lastPathComponent }
        XCTAssertEqual(file("/"), "index.html")
        XCTAssertEqual(file("/thread/abc"), "index.html")
        XCTAssertEqual(file("/icons/icon-192.png"), "icon-192.png")
        XCTAssertEqual(assets.file(for: PageAssets.artifactFrame)?.lastPathComponent, "artifact-frame.html")
        XCTAssertNil(file("/../Info.plist"))
        XCTAssertNil(file("/%2e%2e/Info.plist"))
        XCTAssertNil(assets.file(for: URL(string: "bosun-app://elsewhere/index.html")!))
    }

    // MARK: - Against apps/ios/Tests/server.ts

    private func server() throws -> String {
        try XCTUnwrap(ProcessInfo.processInfo.environment["BOSUN_TEST_SERVER"], "Start apps/ios/Tests/server.ts first")
    }

    func testRequestsCarryTheSessionCookieAndTheServersOrigin() async throws {
        let server = try server()
        let result = try await evaluate("""
        const request = async (key, path, options = {}) => {
          await call("http.start", {
            request: key, url: "http://" + server + path, method: "GET", headers: [], credentials: true,
            redirect: "follow", hasBody: false, ...options,
          });
          if (options.hasBody) {
            await call("http.write", { request: key, data: btoa("first "), end: false });
            await call("http.write", { request: key, data: btoa("second"), end: true });
          }
          const last = await event(e => e.request === key && (e.event === "http.end" || e.event === "http.error"));
          const response = bosunTest.events.find(e => e.request === key && e.event === "http.response");
          const body = bosunTest.events.filter(e => e.request === key && e.event === "http.data").map(e => atob(e.data)).join("");
          return { end: last.event, status: response?.status, cookie: response?.headers.some(([name]) => /^set-cookie$/i.test(name)), body };
        };
        const signIn = await request("t1", "/sign-in");
        const echo = JSON.parse((await request("t2", "/echo", { method: "POST", hasBody: true })).body);
        const anonymous = JSON.parse((await request("t3", "/echo", { credentials: false })).body);
        const redirect = await request("t4", "/redirect", { redirect: "error" });
        const followed = JSON.parse((await request("t5", "/redirect")).body);
        return JSON.stringify([signIn, echo, anonymous, redirect.end, followed.method]);
        """, ["server": server])
        XCTAssertEqual(result as? String, #"[{"end":"http.end","status":200,"cookie":false,"body":"ok"},"#
            + #"{"method":"POST","cookie":"session=test","origin":"http://\#(server)","body":"first second"},"#
            + #"{"method":"GET","cookie":null,"origin":null,"body":""},"http.error","GET"]"#)
    }

    func testThePageEndsAboveTheKeyboard() async throws {
        let page = try self.page
        func height() -> CGFloat { page.webView.frame.height }
        let full = height()
        // The page brings up the keyboard only after a tap, so a native field does it here.
        let field = UITextField()
        page.view.addSubview(field)
        defer { field.removeFromSuperview() }
        XCTAssertTrue(field.becomeFirstResponder())
        for _ in 0..<300 where height() > full - 200 { try await Task.sleep(for: .milliseconds(100)) }
        XCTAssertLessThan(height(), full - 200)

        let inner = try await evaluate("""
        for (let i = 0; i < 100 && innerHeight > limit; i++) await new Promise(resolve => setTimeout(resolve, 100));
        return innerHeight;
        """, ["limit": full - 200])
        XCTAssertEqual(try XCTUnwrap(inner as? Double), height(), accuracy: 1)

        field.resignFirstResponder()
        for _ in 0..<300 where height() < full { try await Task.sleep(for: .milliseconds(100)) }
        XCTAssertEqual(height(), full)
    }

    func testTheSignInScreenOffersTheServersProviders() async throws {
        let shown = try await evaluate("""
        for (let i = 0; i < 600; i++) {
          if (document.querySelector('[data-testid="signin-oauth-google-btn"]')) return true;
          await new Promise(resolve => setTimeout(resolve, 100));
        }
        return false;
        """)
        let attachment = XCTAttachment(image: try await page.webView.takeSnapshot(configuration: nil))
        attachment.name = "sign-in"
        attachment.lifetime = .keepAlways
        add(attachment)
        XCTAssertEqual(shown as? Bool, true)
    }

    func testSignInReturnsTheLinkOfTheAuthenticationSheet() async throws {
        let link = try await evaluate("""
        return (await call("auth.signIn", { url: "https://api.example.test/v0/auth/oauth/start?state=abc&return=app" })).result;
        """)
        XCTAssertEqual(link as? String, "bosun://auth/callback?code=test&state=abc")
        let plain = try await evaluate("""
        return (await call("auth.signIn", { url: "http://api.example.test/v0/auth/oauth/start" })).ok;
        """)
        XCTAssertEqual(plain as? Bool, false)
    }

    func testSocketsSendNoOriginAndReportHowTheyClosed() async throws {
        let server = try server()
        let result = try await evaluate("""
        await call("ws.open", { socket: "t6", url: "ws://" + server + "/ws" });
        await event(e => e.event === "ws.open" && e.socket === "t6");
        await call("ws.send", { socket: "t6", data: "hello ü" });
        const message = await event(e => e.event === "ws.message" && e.socket === "t6");
        await call("ws.send", { socket: "t6", data: "close" });
        const close = await event(e => e.event === "ws.close" && e.socket === "t6");
        await call("ws.open", { socket: "t7", url: "ws://" + server + "/no-socket" });
        const refused = await event(e => e.event === "ws.close" && e.socket === "t7");
        const plain = await call("ws.open", { socket: "t8", url: "ws://example.com/ws" });
        return JSON.stringify([JSON.parse(message.data), close.code, close.reason, refused.code, plain.ok]);
        """, ["server": server])
        XCTAssertEqual(result as? String, #"[{"origin":null,"text":"hello ü"},4001,"done",1006,false]"#)
    }
}
