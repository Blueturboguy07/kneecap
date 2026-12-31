import UIKit
import SwiftUI
import WebKit
import Capacitor

/// Capacitor does NOT auto-discover app-local plugin classes on iOS — a
/// plugin that lives in the app target (not an SPM/pod plugin package) must
/// be handed to the bridge in `capacitorDidLoad`. Nothing did this, so on a
/// real device every `NativeBridge.*` call failed with
/// `"NativeBridge" plugin is not implemented on ios` the moment the first
/// tap reached the bridge (found live on the founder's iPhone, 2026-08-18;
/// Android has always done the equivalent `registerPlugin(...)` in
/// MainActivity.onCreate). Defined here in SceneDelegate.swift so no
/// project.pbxproj file-list surgery is needed.
class KneecapBridgeViewController: CAPBridgeViewController {
    private var pageWatch: PageWatch?

    override open func capacitorDidLoad() {
        // Black from the first frame, like LaunchScreen.storyboard and every
        // app screen. A WKWebView draws white until the bundle paints its
        // first frame (blind test 1.0.4: seconds of white on a cold launch);
        // a non-opaque web view shows this black instead. Capacitor calls
        // capacitorDidLoad from loadView, after it made the web view.
        webView?.isOpaque = false
        webView?.backgroundColor = .black
        webView?.scrollView.backgroundColor = .black
        #if targetEnvironment(simulator)
        // The simulator's WebGPU starts, but the first real frame fails with
        // a wgpu "Out of Memory" panic that leaves the wasm compositor
        // unusable (1.0.4 simulator test). The preview draws with Canvas 2D
        // there from the start (editor-core compositor/gpu.ts reads this
        // flag). Device builds never have this code.
        webView?.configuration.userContentController.addUserScript(
            WKUserScript(
                source: "window.__KNEECAP_NO_GPU__ = 'ios-simulator';",
                injectionTime: .atDocumentStart,
                forMainFrameOnly: true
            )
        )
        #endif
        bridge?.registerPluginInstance(NativeBridgePlugin())
        #if DEBUG
        // The M1 spike's diagnostics plugin is a developer tool: Debug builds only.
        bridge?.registerPluginInstance(SpikeDiagnosticsPlugin())
        #endif
        // Sign in with publik — see PublikGatePlugin.swift.
        bridge?.registerPluginInstance(PublikGatePlugin())
        // Capacitor loads the page right after this (viewDidLoad).
        if let webView, let url = bridge?.config.appStartServerURL {
            pageWatch = PageWatch(webView: webView, url: url)
        }
    }
}

/// Loads the page again when it does not come. On iOS 17 a few starts of a hundred stayed black for minutes: the log
/// had "Loading app" and never "WebView loaded" (1.0.17 to 1.0.19). The page says "ready" as soon as its code runs
/// (src/main.ts). Before that it has no work that a second load could lose; after it, nothing here loads the page.
final class PageWatch: NSObject, WKNavigationDelegate, WKScriptMessageHandler {
    private weak var webView: WKWebView?
    private let url: URL
    private let wait: TimeInterval
    /// Capacitor's own delegate. It gets every call.
    private let capacitor: WKNavigationDelegate?
    private var isReady = false
    private var secondTries = 0
    private var timer: Timer?

    init(webView: WKWebView, url: URL, wait: TimeInterval = 15) {
        self.webView = webView
        self.url = url
        self.wait = wait
        capacitor = webView.navigationDelegate
        super.init()
        webView.configuration.userContentController.add(self, name: "kneecapPage")
        webView.navigationDelegate = self
        startTimer()
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        isReady = true
        timer?.invalidate()
    }

    /// Capacitor reloads the page here. WebKit does nothing for a reload when no page came before.
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        capacitor?.webViewWebContentProcessDidTerminate?(webView)
        if isReady {
            isReady = false
            secondTries = 0
            startTimer()
        } else {
            loadAgain("the web process ended")
        }
    }

    private func startTimer() {
        timer?.invalidate()
        timer = Timer.scheduledTimer(withTimeInterval: wait, repeats: false) { [weak self] _ in
            self?.loadAgain("no page after \(Int(self?.wait ?? 0)) s")
        }
    }

    private func loadAgain(_ why: String) {
        guard !isReady, secondTries < 3, let webView else { return }
        secondTries += 1
        NSLog("[kneecap-start] %@: load %d", why, secondTries + 1)
        webView.load(URLRequest(url: url))
        startTimer()
    }

    override func responds(to selector: Selector!) -> Bool {
        super.responds(to: selector) || capacitor?.responds(to: selector) == true
    }

    override func forwardingTarget(for selector: Selector!) -> Any? { capacitor }
}

class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options connectionOptions: UIScene.ConnectionOptions) {
        guard let windowScene = scene as? UIWindowScene else { return }

        window = UIWindow(windowScene: windowScene)
        window?.backgroundColor = .black

        // The WebView loads first. "Sign in with publik" (with
        // PUBLIK_GATE_MODE=required) is the first screen of a new install;
        // after it, the web app asks PublikGatePlugin.showFirstRun for the
        // native first-run screen (kneecap M3 item 6, FirstRunView.swift).
        window?.rootViewController = KneecapBridgeViewController()

        window?.makeKeyAndVisible()

        SceneDelegateProxy.shared.scene(scene, willConnectTo: session, options: connectionOptions)
        if connectionOptions.shortcutItem != nil { openReport() }
    }

    /// "Report a Bug" in the menu of the app's icon: the only item there (Info.plist, UIApplicationShortcutItems).
    func windowScene(_ windowScene: UIWindowScene, performActionFor shortcutItem: UIApplicationShortcutItem, completionHandler: @escaping (Bool) -> Void) {
        openReport()
        completionHandler(true)
    }

    private func openReport() {
        guard let controller = window?.rootViewController as? CAPBridgeViewController else { return }
        controller.loadViewIfNeeded()
        (controller.bridge?.plugin(withName: "PublikGate") as? PublikGatePlugin)?.openReport()
    }

    func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
        #if DEBUG
        // kneecap M1 spike — throwaway deep link (`kneecap-spike://open`)
        // that navigates the already-loaded WKWebView to spike.html, the
        // hidden diagnostics screen (docs/SPIKE-GUIDE.md has the exact
        // trigger commands). Debug builds only: the scheme is added to the
        // built Info.plist by the "Debug-only items" build phase, and
        // spike.html is only in a KNEECAP_DEBUG_TOOLS=1 web build. Always
        // still forwards to SceneDelegateProxy so Capacitor's own URL-open
        // plugin handling (e.g. OAuth deep links) is untouched.
        if let url = URLContexts.first?.url, url.scheme == "kneecap-spike" {
            navigateToSpikeHarness()
        }
        #endif
        SceneDelegateProxy.shared.scene(scene, openURLContexts: URLContexts)
    }

    #if DEBUG
    private func navigateToSpikeHarness() {
        guard let bridgeViewController = window?.rootViewController as? CAPBridgeViewController,
              let webView = bridgeViewController.bridge?.webView else {
            // First-run screen hasn't handed off to the bridge yet, or the
            // bridge isn't ready — see docs/SPIKE-GUIDE.md's "open the app
            // and wait for it to finish loading first" instruction.
            return
        }
        webView.evaluateJavaScript("window.location.href = 'spike.html';")
    }
    #endif

    func scene(_ scene: UIScene, continue userActivity: NSUserActivity) {
        SceneDelegateProxy.shared.scene(scene, continue: userActivity)
    }
}
