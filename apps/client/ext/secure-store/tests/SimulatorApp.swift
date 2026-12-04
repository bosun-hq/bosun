import UIKit

@_silgen_name("bosun_keychain_smoke")
private func runFixture(_ operation: UnsafePointer<CChar>, _ key: UnsafePointer<CChar>) -> Int32

@main
final class SimulatorApp: UIResponder, UIApplicationDelegate {
    var window: UIWindow?

    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]?
    ) -> Bool {
        let window = UIWindow(frame: UIScreen.main.bounds)
        window.rootViewController = UIViewController()
        window.makeKeyAndVisible()
        self.window = window

        DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) {
            let args = CommandLine.arguments
            guard args.count == 3 else { exit(2) }
            let result = args[1].withCString { operation in
                args[2].withCString { key in runFixture(operation, key) }
            }
            let message = "bosun-keychain-smoke:\(args[1]):\(result == 0 ? "ok" : "failed")\n"
            FileHandle.standardOutput.write(Data(message.utf8))
            exit(result)
        }
        return true
    }
}
