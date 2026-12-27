import AuthenticationServices
import Foundation
import Capacitor
import SafariServices
import SwiftUI
import UIKit
import WebKit

/// Sign in with publik: the iOS half of `packages/native-bridge/src/publik-host.ts`.
/// The gate itself (the screens, the wallet checks, usage counting) is
/// TypeScript: `apps/mobile/src/publik/publik.ts`. This plugin gives it:
///   - `launchInfo`: the app version, the device, and the launch settings
///     (environment, else `-NAME value` launch arguments) named in `settingNames`.
///     PUBLIK_API_BASE_URL is a test hook: only a Debug build, or a build with the
///     Swift condition PUBLIK_TEST_HOOKS, reads it;
///   - `readFile` / `writeFile` / `removeFile`: `Application Support/publik/<name>`, mode 0600,
///     not backed up, for three names only (the credential, the install ID, the opt-out);
///   - `openSignIn`: Sign in with publik INSIDE the app. publik's sign-in page (/embed/claim/<code>)
///     in a full-screen WKWebView of the app (`PublikSignInViewController`, below). No browser and no
///     Safari sheet opens. It resolves `{ result: "done" }` when the page reaches /embed/done and
///     `{ result: "closed" }` when the person taps Close;
///   - `openBrowser`: a Settings page (Help and support, Privacy policy, Delete account, a license's
///     source) in an SFSafariViewController. The sign-in never uses it;
///   - `finishSelfTest`: prints the self-test line to stdout, then ends the app;
///   - the `foreground` event: the app became active, or the Settings browser closed;
///   - the `report` event: "Report a Bug" in the menu of the app's icon (SceneDelegate.swift), or the bug
///     button of the sign-in view. The page is in the web app. The event waits for the web app to listen;
///   - `showFirstRun`: kneecap's first-run screen (FirstRunView.swift), once per install. The
///     web app calls it AFTER the gate, so "Sign in with publik" is the first screen of a new
///     install (PUBLIK_GATE_MODE=required).
/// Registered in `KneecapBridgeViewController.capacitorDidLoad` (SceneDelegate.swift);
/// `jsName` matches `registerPlugin("PublikGate")` on the TS side.
@objc(PublikGatePlugin)
public class PublikGatePlugin: CAPPlugin, CAPBridgedPlugin, SFSafariViewControllerDelegate {
    public let identifier = "PublikGatePlugin"
    public let jsName = "PublikGate"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "launchInfo", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "readFile", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "writeFile", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "removeFile", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "openSignIn", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "openBrowser", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "finishSelfTest", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "showFirstRun", returnType: CAPPluginReturnPromise),
    ]

    /// The launch settings the gate reads. Nothing else is read.
    /// `SIMCTL_CHILD_PUBLIK_SELF_TEST=1 xcrun simctl launch ...` sets the environment;
    /// `xcrun simctl launch <device> dev.kneecap.app -PUBLIK_SELF_TEST 1` passes an argument.
    #if DEBUG || PUBLIK_TEST_HOOKS
    static let settingNames = ["PUBLIK_SELF_TEST", "PUBLIK_API_BASE_URL", "DO_NOT_TRACK", "PUBLIK_TELEMETRY", "PUBLIK_TELEMETRY_DEBUG"]
    #else
    static let settingNames = ["PUBLIK_SELF_TEST", "DO_NOT_TRACK", "PUBLIK_TELEMETRY", "PUBLIK_TELEMETRY_DEBUG"]
    #endif

    static func launchSetting(_ name: String) -> String? {
        if let value = ProcessInfo.processInfo.environment[name], !value.isEmpty { return value }
        let args = ProcessInfo.processInfo.arguments
        if let i = args.firstIndex(of: "-\(name)"), i + 1 < args.count, !args[i + 1].isEmpty { return args[i + 1] }
        return nil
    }

    #if arch(arm64)
    static let arch = "arm64"
    #elseif arch(x86_64)
    static let arch = "x64"
    #else
    static let arch = ""
    #endif

    private var activeObserver: NSObjectProtocol?
    private weak var browser: SFSafariViewController?
    private weak var signInView: PublikSignInViewController?
    private weak var firstRun: UIHostingController<FirstRunView>?

    override public func load() {
        activeObserver = NotificationCenter.default.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
            self?.notifyListeners("foreground", data: [:])
        }
    }

    deinit {
        if let activeObserver { NotificationCenter.default.removeObserver(activeObserver) }
    }

    @objc func launchInfo(_ call: CAPPluginCall) {
        var settings = JSObject()
        for name in Self.settingNames {
            if let value = Self.launchSetting(name) { settings[name] = value }
        }
        let version = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? ""
        DispatchQueue.main.async {
            call.resolve(["appVersion": version, "deviceName": UIDevice.current.name, "arch": Self.arch, "system": Self.system, "settings": settings])
        }
    }

    /// For a bug report, for example "iOS 26.5, iPhone17,3". The web view does not know it.
    private static var system: String {
        var info = utsname()
        uname(&info)
        let model = withUnsafeBytes(of: &info.machine) { String(decoding: $0.prefix { $0 != 0 }, as: UTF8.self) }
        return "iOS \(UIDevice.current.systemVersion), \(model)"
    }

    // MARK: bug report

    /// Opens the page "Report a Bug" of the web app. A native screen over the web app closes first.
    func openReport() {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            if let firstRun = self.firstRun, firstRun.presentingViewController != nil { return firstRun.rootView.onReport() }
            self.signInView?.finish(.closed)
            self.browser?.dismiss(animated: true)
            self.notifyListeners("report", data: [:], retainUntilConsumed: true)
        }
    }

    // MARK: files

    private static let allowedNames = try! NSRegularExpression(pattern: "^(apps/[a-z0-9-]+\\.json|telemetry\\.json|consent\\.json)$")

    private static var publikDir: URL {
        FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0].appendingPathComponent("publik", isDirectory: true)
    }

    private static func fileURL(_ name: String?) -> URL? {
        guard let name, allowedNames.firstMatch(in: name, range: NSRange(name.startIndex..., in: name)) != nil else { return nil }
        return publikDir.appendingPathComponent(name)
    }

    @objc func readFile(_ call: CAPPluginCall) {
        guard let url = Self.fileURL(call.getString("name")) else { return call.reject("publik: this file name is not allowed.") }
        if let text = try? String(contentsOf: url, encoding: .utf8) { call.resolve(["text": text]) } else { call.resolve([:]) }
    }

    @objc func writeFile(_ call: CAPPluginCall) {
        guard let url = Self.fileURL(call.getString("name")), let text = call.getString("text") else {
            return call.reject("publik: this file name is not allowed.")
        }
        let data = Data(text.utf8)
        do {
            try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
            var root = Self.publikDir
            var values = URLResourceValues()
            values.isExcludedFromBackup = true // the install key belongs to this phone only
            try? root.setResourceValues(values)
            if call.getBool("exclusive", false) {
                let fd = Darwin.open(url.path, O_WRONLY | O_CREAT | O_EXCL, 0o600)
                guard fd >= 0 else { return call.resolve(["written": false]) } // the file is there already
                let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
                handle.write(data)
                try? handle.close()
            } else {
                try data.write(to: url, options: .atomic)
                try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
            }
            call.resolve(["written": true])
        } catch {
            call.resolve(["written": false])
        }
    }

    @objc func removeFile(_ call: CAPPluginCall) {
        guard let url = Self.fileURL(call.getString("name")) else { return call.reject("publik: this file name is not allowed.") }
        try? FileManager.default.removeItem(at: url)
        call.resolve(["removed": !FileManager.default.fileExists(atPath: url.path)])
    }

    // MARK: sign-in inside the app

    @objc func openSignIn(_ call: CAPPluginCall) {
        guard let raw = call.getString("url"), let url = URL(string: raw), PublikEmbed.isClaim(url) else {
            return call.reject("publik: not publik's sign-in page.")
        }
        DispatchQueue.main.async { [weak self] in
            guard let self, let root = self.bridge?.viewController else { return call.reject("publik: the app is not ready.") }
            self.signInView?.finish(.closed) // one sign-in view at a time
            // Ask publik for the Google and GitHub buttons: the view opens them in the system sign-in sheet.
            let view = PublikSignInViewController(url: PublikEmbed.withSignInSheet(url)) { result in
                call.resolve(["result": result.rawValue])
            }
            view.onReport = { [weak self] in self?.openReport() }
            self.signInView = view
            var top = root
            while let next = top.presentedViewController, !next.isBeingDismissed { top = next }
            top.present(view, animated: true)
        }
    }

    // MARK: Settings pages (never the sign-in)

    @objc func openBrowser(_ call: CAPPluginCall) {
        guard let raw = call.getString("url"), let url = URL(string: raw), ["https", "http"].contains(url.scheme?.lowercased() ?? "") else {
            return call.reject("publik: not a web address.")
        }
        DispatchQueue.main.async { [weak self] in
            guard let self, let presenter = self.bridge?.viewController else { return call.reject("publik: the app is not ready.") }
            self.browser?.dismiss(animated: false)
            let safari = SFSafariViewController(url: url)
            safari.delegate = self
            safari.dismissButtonStyle = .done
            // Over the app, not instead of it: the web view stays in the window, so its page stays live.
            safari.modalPresentationStyle = .overFullScreen
            self.browser = safari
            presenter.present(safari, animated: true)
            call.resolve()
        }
    }

    public func safariViewControllerDidFinish(_ controller: SFSafariViewController) {
        browser = nil
        notifyListeners("foreground", data: [:])
    }

    // MARK: first-run screen

    @objc func showFirstRun(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [weak self] in
            // Seen before, or nothing to present on: the app goes on (it waits for this call).
            guard let self, self.bridge?.viewController != nil,
                  !UserDefaults.standard.bool(forKey: FirstRunView.completedDefaultsKey) else { return call.resolve() }
            let controller = UIHostingController(rootView: FirstRunView(onFinish: {}, onReport: {}))
            // `report`: the person tapped the bug button. The web app opens the page, then it calls this again.
            let end = { [weak controller] (report: Bool) -> Void in
                guard let controller else { return call.resolve() }
                controller.dismiss(animated: true) { call.resolve(["report": report]) }
            }
            // FirstRunView saves "seen" itself when the person taps Get Started.
            controller.rootView = FirstRunView(onFinish: { end(false) }, onReport: { end(true) })
            controller.modalPresentationStyle = .fullScreen
            self.firstRun = controller
            self.present(controller, attempt: 0)
        }
    }

    /// Presents over the bridge, after the sign-in view (if any) has gone: it closes before the gate passes.
    private func present(_ controller: UIHostingController<FirstRunView>, attempt: Int) {
        guard let root = bridge?.viewController else { controller.rootView.onFinish(); return }
        if root.presentedViewController != nil && attempt < 20 {
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { [weak self] in self?.present(controller, attempt: attempt + 1) }
            return
        }
        var top = root
        while let next = top.presentedViewController { top = next }
        top.present(controller, animated: false)
    }

    // MARK: self-test

    @objc func finishSelfTest(_ call: CAPPluginCall) {
        let line = call.getString("line") ?? "publik self-test: failed: no result"
        FileHandle.standardOutput.write(Data((line + "\n").utf8)) // unbuffered: `simctl launch --console-pty` or `--stdout=<file>`
        NSLog("%@", line)
        call.resolve()
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) { exit(0) }
    }
}

/// The addresses of the sign-in inside the app (the same checks as isEmbedClaimUrl / isEmbedDoneUrl in
/// apps/mobile/src/publik/publik.ts).
enum PublikEmbed {
    static let host = "publikhq.com"

    /// The page the view may start on: https://publikhq.com/embed/claim/<code>.
    static func isClaim(_ url: URL) -> Bool {
        url.scheme?.lowercased() == "https" && url.host?.lowercased() == host && url.user == nil && url.password == nil
            && url.port == nil && url.path.hasPrefix("/embed/claim/") && url.path.count > "/embed/claim/".count
    }

    /// The last page of the sign-in: https://publikhq.com/embed/done, or a path under it.
    static func isDone(_ url: URL?) -> Bool {
        guard let url, url.scheme?.lowercased() == "https", url.host?.lowercased() == host, url.port == nil else { return false }
        return url.path == "/embed/done" || url.path.hasPrefix("/embed/done/")
    }

    // Google and GitHub in the system sign-in sheet (1.0.11). Google and GitHub refuse to sign in inside an app's web
    // view. With `?signin=sheet&cb=kneecap://publik-signin-done`, publik's page shows "Continue with Google" and
    // "Continue with GitHub". A press moves the page to `publik-signin://oauth?url=<publik's /signin-popup page>`. The
    // view cancels that move and opens the page in the system sign-in sheet (ASWebAuthenticationSession). There the
    // person signs in and presses Continue; the page then moves to the cb address, which ends the sheet. The embedded
    // page asks publik for the result by itself and moves to /embed/done as before.

    /// The app's own URL scheme (Info.plist CFBundleURLTypes). It ends the sign-in sheet.
    static let sheetCallbackScheme = "kneecap"
    /// The address that ends the sign-in sheet: kneecap://publik-signin-done (never a web address).
    static let sheetCallback = "\(sheetCallbackScheme)://publik-signin-done"
    /// The only pages the sign-in sheet may open: publik's sign-in window.
    static let sheetPagePrefix = "https://\(host)/signin-popup?"

    /// The sign-in page with `signin=sheet` and `cb=kneecap://publik-signin-done`, so that publik shows the Google and
    /// GitHub buttons. The other query items stay; an old `signin` or `cb` is replaced.
    static func withSignInSheet(_ url: URL) -> URL {
        guard var parts = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return url }
        var items = (parts.queryItems ?? []).filter { $0.name != "signin" && $0.name != "cb" }
        items.append(URLQueryItem(name: "signin", value: "sheet"))
        items.append(URLQueryItem(name: "cb", value: sheetCallback))
        parts.queryItems = items
        return parts.url ?? url
    }

    /// The page asks for the sign-in sheet: a move to `publik-signin:…`. The view cancels every such move.
    static func isSheetRequest(_ url: URL) -> Bool {
        url.scheme?.lowercased() == "publik-signin"
    }

    /// The page to open in the sign-in sheet, from `publik-signin://oauth?url=<address>`: only an address that starts
    /// with https://publikhq.com/signin-popup? (no user name, no password, no other port, the path /signin-popup).
    /// nil for anything else: then no sheet opens.
    static func sheetURL(from request: URL) -> URL? {
        guard isSheetRequest(request), request.host?.lowercased() == "oauth",
              let items = URLComponents(url: request, resolvingAgainstBaseURL: false)?.queryItems else { return nil }
        let values = items.filter { $0.name == "url" }.compactMap(\.value)
        guard values.count == 1, let text = values.first, text.hasPrefix(sheetPagePrefix),
              !text.contains(where: { $0.isWhitespace || $0 == "\\" }),
              let url = URL(string: text), url.scheme == "https", url.host == host, url.port == nil,
              url.user == nil, url.password == nil, url.path == "/signin-popup"
        else { return nil }
        return url
    }
}

/// Sign in with publik inside the app: publik's /embed/claim/<code> page in a full-screen WKWebView.
/// The rules (the same as publikhq.com/sdk/publik.rn.md, PublikSignIn.tsx):
///   - no browser opens: the view never gives a URL to another app (no UIApplication.open, no Safari
///     sheet). A link that asks for a new window loads in this same view;
///   - https only: every other address (mailto:, tel:, an app's own scheme) goes nowhere;
///   - Google and GitHub (1.0.11): the page's move to publik-signin://oauth?url=… never happens. The view
///     opens the address in the system sign-in sheet (ASWebAuthenticationSession), only for the page itself
///     and only when it is publik's /signin-popup page (PublikEmbed.sheetURL). The page waits for the result
///     by itself. When the sheet ends (Continue, or Cancel), nothing else changes here;
///   - it keeps nothing: a website data store in memory only, so no cookie or session of publik stays
///     on the phone after the view closes;
///   - it ends with `.done` when the page reaches https://publikhq.com/embed/done (or a path under it),
///     and with `.closed` when the person taps Close. The gate then reads GET /wallet again.
final class PublikSignInViewController: UIViewController, WKNavigationDelegate, WKUIDelegate, ASWebAuthenticationPresentationContextProviding {
    enum Result: String { case done, closed }

    private let startURL: URL
    private var onEnd: ((Result) -> Void)?
    /// The bug button next to Close.
    var onReport: (() -> Void)?
    private var webView: WKWebView?
    private var urlObservation: NSKeyValueObservation?
    /// The page asked for /embed/done: the sign-in is over, also when that page then fails to load.
    private var reachedDone = false
    /// The system sign-in sheet for Google or GitHub, while it is open, and its id (an old sheet's end changes nothing).
    private var sheet: ASWebAuthenticationSession?
    private var sheetID: UUID?
    private let spinner = UIActivityIndicatorView(style: .medium)
    private let message = UILabel()

    init(url: URL, onEnd: @escaping (Result) -> Void) {
        startURL = url
        self.onEnd = onEnd
        super.init(nibName: nil, bundle: nil)
        // Over the app, not instead of it: the app's own web view stays in the window.
        modalPresentationStyle = .overFullScreen
        modalPresentationCapturesStatusBarAppearance = true
        isModalInPresentation = true
        overrideUserInterfaceStyle = .light // publik's page is light
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

    override var preferredStatusBarStyle: UIStatusBarStyle { .darkContent }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .white
        view.accessibilityIdentifier = "publik-sign-in"

        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent() // in memory only: nothing stays after the view closes
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        config.dataDetectorTypes = [] // no phone number or address turns into a link to another app
        let web = WKWebView(frame: .zero, configuration: config)
        web.navigationDelegate = self
        web.uiDelegate = self
        web.allowsLinkPreview = false // no long-press preview with "Open in Safari"
        web.isOpaque = false
        web.backgroundColor = .white
        web.accessibilityIdentifier = "publik-sign-in-page"
        web.translatesAutoresizingMaskIntoConstraints = false
        webView = web

        let close = UIButton(type: .system)
        close.setTitle("Close", for: .normal)
        close.titleLabel?.font = .systemFont(ofSize: 17, weight: .semibold)
        close.tintColor = .black
        close.accessibilityIdentifier = "publik-sign-in-close"
        close.addTarget(self, action: #selector(closeTapped), for: .touchUpInside)
        close.translatesAutoresizingMaskIntoConstraints = false

        // A circle of 32 pt in a touch area of 44 pt.
        var look = UIButton.Configuration.filled()
        look.image = UIImage(systemName: "ladybug")
        look.preferredSymbolConfigurationForImage = .init(pointSize: 15)
        look.baseForegroundColor = .black
        look.contentInsets = .zero
        look.background.backgroundColor = UIColor(white: 0.93, alpha: 1)
        look.background.backgroundInsets = .init(top: 6, leading: 6, bottom: 6, trailing: 6)
        look.background.cornerRadius = 16
        look.cornerStyle = .fixed
        let report = UIButton(configuration: look, primaryAction: UIAction { [weak self] _ in self?.onReport?() })
        report.accessibilityLabel = "Report a Bug"
        report.translatesAutoresizingMaskIntoConstraints = false

        spinner.hidesWhenStopped = true
        spinner.translatesAutoresizingMaskIntoConstraints = false

        message.text = "publik is not reachable. Check your connection, then tap Close and try again."
        message.textColor = .darkGray
        message.font = .preferredFont(forTextStyle: .body)
        message.adjustsFontForContentSizeCategory = true
        message.numberOfLines = 0
        message.textAlignment = .center
        message.isHidden = true
        message.translatesAutoresizingMaskIntoConstraints = false

        view.addSubview(web)
        view.addSubview(report)
        view.addSubview(close)
        view.addSubview(spinner)
        view.addSubview(message)
        let safe = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            close.topAnchor.constraint(equalTo: safe.topAnchor),
            close.trailingAnchor.constraint(equalTo: safe.trailingAnchor, constant: -8),
            close.heightAnchor.constraint(greaterThanOrEqualToConstant: 44),
            close.widthAnchor.constraint(greaterThanOrEqualToConstant: 64),
            report.centerYAnchor.constraint(equalTo: close.centerYAnchor),
            report.trailingAnchor.constraint(equalTo: close.leadingAnchor),
            report.widthAnchor.constraint(equalToConstant: 44),
            report.heightAnchor.constraint(equalToConstant: 44),
            web.topAnchor.constraint(equalTo: close.bottomAnchor),
            web.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            web.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            web.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            spinner.centerXAnchor.constraint(equalTo: web.centerXAnchor),
            spinner.centerYAnchor.constraint(equalTo: web.centerYAnchor),
            message.centerYAnchor.constraint(equalTo: web.centerYAnchor),
            message.leadingAnchor.constraint(equalTo: safe.leadingAnchor, constant: 24),
            message.trailingAnchor.constraint(equalTo: safe.trailingAnchor, constant: -24),
        ])

        // A page that moves to /embed/done without a new load (history.pushState) ends the view too.
        urlObservation = web.observe(\.url, options: [.new]) { [weak self] webView, _ in
            DispatchQueue.main.async {
                guard let self, !webView.isLoading, PublikEmbed.isDone(webView.url) else { return }
                self.finish(.done)
            }
        }
        spinner.startAnimating()
        web.load(URLRequest(url: startURL))
    }

    @objc private func closeTapped() { finish(.closed) }

    /// Closes the view and reports how it ended, once. A sign-in sheet that is still open closes first.
    func finish(_ result: Result) {
        guard let onEnd else { return }
        self.onEnd = nil
        urlObservation?.invalidate()
        urlObservation = nil
        if let web = webView {
            web.stopLoading()
            web.navigationDelegate = nil
            web.uiDelegate = nil
        }
        let sheetWasOpen = sheet != nil
        cancelSheet()
        guard let presenter = presentingViewController else { return onEnd(result) }
        // The presenter dismisses every screen above it, the sheet too. A short wait first lets the sheet start its
        // own dismissal, so the two do not run at the same time.
        DispatchQueue.main.asyncAfter(deadline: .now() + (sheetWasOpen ? 0.4 : 0)) {
            presenter.dismiss(animated: true) { onEnd(result) }
        }
    }

    // MARK: The system sign-in sheet (Google and GitHub)

    /// Opens publik's /signin-popup page in the system sign-in sheet. It shares the Safari sign-in of the iPhone
    /// (prefersEphemeralWebBrowserSession = false), so a person who is signed in to Google there signs in faster.
    /// It ends at kneecap://publik-signin-done (publik's Continue) or when the person cancels it. Either way this view
    /// changes nothing: the page in it asks publik for the result by itself, and it has its own Cancel.
    private func openSheet(_ page: URL) {
        cancelSheet() // one sheet at a time
        let id = UUID()
        let onSheetEnd: ASWebAuthenticationSession.CompletionHandler = { [weak self] _, _ in
            DispatchQueue.main.async {
                guard let self, self.sheetID == id else { return }
                self.sheet = nil
                self.sheetID = nil
            }
        }
        let session: ASWebAuthenticationSession
        if #available(iOS 17.4, *) {
            session = ASWebAuthenticationSession(url: page, callback: ASWebAuthenticationSession.Callback.customScheme(PublikEmbed.sheetCallbackScheme), completionHandler: onSheetEnd)
        } else {
            session = ASWebAuthenticationSession(url: page, callbackURLScheme: PublikEmbed.sheetCallbackScheme, completionHandler: onSheetEnd)
        }
        session.presentationContextProvider = self
        session.prefersEphemeralWebBrowserSession = false
        sheet = session
        sheetID = id
        if !session.start(), sheetID == id {
            sheet = nil
            sheetID = nil
        }
    }

    /// Closes the sign-in sheet, if one is open.
    private func cancelSheet() {
        let open = sheet
        sheet = nil
        sheetID = nil
        open?.cancel()
    }

    /// The sheet shows over this view's window (the view is on the screen when the person presses a button).
    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        view.window ?? presentingViewController?.view.window ?? ASPresentationAnchor()
    }

    // MARK: WKNavigationDelegate

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = navigationAction.request.url else { return decisionHandler(.cancel) }
        // "Continue with Google" or "Continue with GitHub": the page moves to publik-signin://oauth?url=…. The move never
        // happens. The sheet opens only for the page itself (the main frame) and only on publik's /signin-popup page.
        if PublikEmbed.isSheetRequest(url) {
            decisionHandler(.cancel)
            if navigationAction.targetFrame?.isMainFrame == true, let page = PublikEmbed.sheetURL(from: url) { openSheet(page) }
            return
        }
        let scheme = url.scheme?.lowercased() ?? ""
        let mainFrame = navigationAction.targetFrame?.isMainFrame ?? true
        if scheme == "https" {
            if mainFrame && PublikEmbed.isDone(url) { reachedDone = true }
            return decisionHandler(.allow)
        }
        // A frame inside the page may start empty (about:blank). Nothing else that is not https loads,
        // and nothing is handed to another app.
        if !mainFrame && scheme == "about" { return decisionHandler(.allow) }
        decisionHandler(.cancel)
    }

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        message.isHidden = true
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        spinner.stopAnimating()
        if reachedDone || PublikEmbed.isDone(webView.url) { finish(.done) }
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        failed(error)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        failed(error)
    }

    private func failed(_ error: Error) {
        spinner.stopAnimating()
        if reachedDone { return finish(.done) } // the sign-in is over; the gate asks publik
        let e = error as NSError
        if e.domain == NSURLErrorDomain && e.code == NSURLErrorCancelled { return } // a load we cancelled
        if e.domain == "WebKitErrorDomain" && e.code == 102 { return } // "frame load interrupted" (a cancelled policy)
        message.isHidden = false
    }

    /// The page's process ended (memory): load the sign-in again rather than show an empty view.
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        guard onEnd != nil else { return }
        webView.load(URLRequest(url: startURL))
    }

    // MARK: WKUIDelegate

    /// A link or script that asks for a new window: the page loads in this same view, never in a browser.
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = navigationAction.request.url, url.scheme?.lowercased() == "https" {
            webView.load(navigationAction.request)
        }
        return nil
    }
}
