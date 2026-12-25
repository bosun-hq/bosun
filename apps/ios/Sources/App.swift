import UIKit
import UserNotifications

@main
final class AppDelegate: UIResponder, UIApplicationDelegate {
    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]?
    ) -> Bool {
        Keychain.forgetPreviousInstallation()
        UNUserNotificationCenter.current().delegate = PushRegistration.shared
        return true
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken token: Data) {
        PushRegistration.shared.received(token)
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: any Error) {
        PushRegistration.shared.received(nil)
    }
}

final class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?
    private var page: PageViewController?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options: UIScene.ConnectionOptions) {
        guard let scene = scene as? UIWindowScene else { return }
        let window = UIWindow(windowScene: scene)
        let page = PageViewController(launchLink: Self.link(options.urlContexts))
        window.overrideUserInterfaceStyle = PageViewController.savedStyle
        window.rootViewController = page
        window.makeKeyAndVisible()
        self.window = window
        self.page = page
    }

    func scene(_ scene: UIScene, openURLContexts contexts: Set<UIOpenURLContext>) {
        if let link = Self.link(contexts) { page?.open(link: link) }
    }

    func sceneWillEnterForeground(_ scene: UIScene) {
        page?.willEnterForeground()
    }

    func sceneDidEnterBackground(_ scene: UIScene) {
        page?.didEnterBackground()
    }

    private static func link(_ contexts: Set<UIOpenURLContext>) -> URL? {
        contexts.map(\.url).first { $0.scheme == "bosun" }
    }
}
