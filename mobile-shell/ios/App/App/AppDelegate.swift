import UIKit
import Capacitor
import WebKit

@UIApplicationMain
class AppDelegate: UIResponder, UIApplicationDelegate {

    var window: UIWindow?

    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        // Override point for customization after application launch.
        return true
    }

    func applicationWillResignActive(_ application: UIApplication) {
        // Sent when the application is about to move from active to inactive state. This can occur for certain types of temporary interruptions (such as an incoming phone call or SMS message) or when the user quits the application and it begins the transition to the background state.
        // Use this method to pause ongoing tasks, disable timers, and invalidate graphics rendering callbacks. Games should use this method to pause the game.
    }

    func applicationDidEnterBackground(_ application: UIApplication) {
        // Use this method to release shared resources, save user data, invalidate timers, and store enough application state information to restore your application to its current state in case it is terminated later.
        // If your application supports background execution, this method is called instead of applicationWillTerminate: when the user quits.
    }

    func applicationWillEnterForeground(_ application: UIApplication) {
        // Called as part of the transition from the background to the active state; here you can undo many of the changes made on entering the background.
    }

    func applicationDidBecomeActive(_ application: UIApplication) {
        // Restart any tasks that were paused (or not yet started) while the application was inactive. If the application was previously in the background, optionally refresh the user interface.
    }

    func applicationWillTerminate(_ application: UIApplication) {
        // Called when the application is about to terminate. Save data if appropriate. See also applicationDidEnterBackground:.
    }

    func application(_ application: UIApplication,
                     configurationForConnecting connectingSceneSession: UISceneSession,
                     options: UIScene.ConnectionOptions) -> UISceneConfiguration {
        let config = UISceneConfiguration(name: "Default Configuration",
                                          sessionRole: connectingSceneSession.role)
        config.delegateClass = SceneDelegate.self
        return config
    }
}

// Medhanta shell (README): Capacitor's view controller, plus windows the page opens. LEAD's e-signature opens a small
// window (window.open) that hands its proof back to the page (postMessage) and closes itself; Capacitor alone would
// send that window to Safari, where it cannot reach the page. Here it opens over the page, in the same web session.
class MainViewController: CAPBridgeViewController {
    private var windows: SignWindows?

    override func capacitorDidLoad() {
        super.capacitorDidLoad()
        guard let web = webView else { return }
        web.configuration.preferences.javaScriptCanOpenWindowsAutomatically = true
        let w = SignWindows(original: web.uiDelegate, host: self)
        windows = w
        web.uiDelegate = w
    }
}

/// Answers "open a window" itself and passes every other web-view question (alerts, camera prompts) to Capacitor.
final class SignWindows: NSObject, WKUIDelegate {
    private weak var original: WKUIDelegate?
    private weak var host: UIViewController?

    init(original: WKUIDelegate?, host: UIViewController) {
        self.original = original
        self.host = host
    }

    override func responds(to aSelector: Selector!) -> Bool {
        super.responds(to: aSelector) || (original?.responds(to: aSelector) ?? false)
    }

    override func forwardingTarget(for aSelector: Selector!) -> Any? {
        (original?.responds(to: aSelector) ?? false) ? original : nil
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for navigationAction: WKNavigationAction,
                 windowFeatures: WKWindowFeatures) -> WKWebView? {
        let child = WKWebView(frame: .zero, configuration: configuration)
        child.uiDelegate = self
        let sheet = UIViewController()
        sheet.view = child
        sheet.modalPresentationStyle = .pageSheet
        host?.present(sheet, animated: true)
        return child
    }

    func webViewDidClose(_ webView: WKWebView) {
        if let sheet = host?.presentedViewController, sheet.view === webView {
            sheet.dismiss(animated: true)
        }
    }
}
