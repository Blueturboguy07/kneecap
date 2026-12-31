// The class PageWatch (apps/mobile/ios/App/App/SceneDelegate.swift) with a real web view of the Mac, without a window.
// CI (.github/workflows/mobile-ci.yml, iOS job) copies the class out of the file, compiles it with this one and runs it:
//   { echo "import WebKit"; sed -n '/^final class PageWatch/,/^}/p' ios/App/App/SceneDelegate.swift; } > PageWatch.swift
//   swiftc -parse-as-library PageWatch.swift scripts/page-watch-test.swift -o page-watch-test && ./page-watch-test
// It prints one line per check and exits 1 when a check fails.
import WebKit

/// The files of the app: the first `silent` loads get no answer.
final class Files: NSObject, WKURLSchemeHandler {
    let silent: Int
    var loads = 0
    init(silent: Int) { self.silent = silent }
    func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
        loads += 1
        if loads <= silent { return }
        let page = Data("<title>came</title><script>webkit.messageHandlers.kneecapPage.postMessage('ready')</script>".utf8)
        task.didReceive(URLResponse(url: task.request.url!, mimeType: "text/html", expectedContentLength: page.count, textEncodingName: "utf-8"))
        task.didReceive(page)
        task.didFinish()
    }
    func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) {}
}

/// What Capacitor does when the web process ends (WebViewDelegationHandler.swift).
final class Capacitor: NSObject, WKNavigationDelegate {
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { webView.reload() }
}

@main
enum PageWatchTest {
    static func main() {
        var failures = 0
        /// Loads the page; with `endAfter` the web process ends after this time. Answers the title and the loads.
        func start(silent: Int, watched: Bool = true, endAfter: TimeInterval? = nil, seconds: TimeInterval) -> (title: String, loads: Int) {
            let files = Files(silent: silent), capacitor = Capacitor(), configuration = WKWebViewConfiguration()
            configuration.setURLSchemeHandler(files, forURLScheme: "capacitor")
            let webView = WKWebView(frame: CGRect(x: 0, y: 0, width: 300, height: 300), configuration: configuration)
            webView.navigationDelegate = capacitor
            let url = URL(string: "capacitor://appassets.androidplatform.net")!
            let watch = watched ? PageWatch(webView: webView, url: url, wait: 2) : nil
            webView.load(URLRequest(url: url))
            if let endAfter {
                RunLoop.main.run(until: Date(timeIntervalSinceNow: endAfter))
                if let id = webView.value(forKey: "_webProcessIdentifier") as? Int32, id > 0 { kill(id, SIGKILL) }
            }
            RunLoop.main.run(until: Date(timeIntervalSinceNow: seconds))
            return withExtendedLifetime(watch) { (webView.title ?? "", files.loads) }
        }
        func check(_ got: (title: String, loads: Int), _ want: (title: String, loads: Int), _ what: String) {
            print("\(got == want ? "OK  " : "FAIL") \(what): \"\(got.title)\" after \(got.loads) load(s)")
            if got != want { failures += 1 }
        }

        check(start(silent: 1, watched: false, seconds: 5), ("", 1), "without the class a load with no answer stays black")
        check(start(silent: 1, seconds: 5), ("came", 2), "a load with no answer: the second one brings the page")
        check(start(silent: 99, seconds: 11), ("", 4), "no answer at all: three second tries, then no more")
        check(start(silent: 0, seconds: 5), ("came", 1), "a page that runs is not loaded again")
        check(start(silent: 1, watched: false, endAfter: 1, seconds: 2), ("", 1), "without the class: black when the web process ends before the page")
        check(start(silent: 1, endAfter: 1, seconds: 1.5), ("came", 2), "the web process ends before the page: it loads at once")
        check(start(silent: 0, endAfter: 1, seconds: 4), ("came", 2), "the web process ends later: only Capacitor's own reload")
        exit(failures == 0 ? 0 : 1)
    }
}
