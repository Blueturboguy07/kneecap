// The rules of the iOS sign-in view's addresses (enum PublikEmbed in apps/mobile/ios/App/App/PublikGatePlugin.swift),
// run as Swift. CI (.github/workflows/mobile-ci.yml, iOS job) copies the enum out of the plugin (it needs only
// Foundation), compiles it with this file and runs it:
//   { echo "import Foundation"; sed -n '/^enum PublikEmbed {/,/^}/p' ios/App/App/PublikGatePlugin.swift; } > PublikEmbed.swift
//   swiftc -parse-as-library PublikEmbed.swift scripts/publik-embed-test.swift -o publik-embed-test && ./publik-embed-test
// It prints one line per check and exits 1 when a check fails.
import Foundation

@main
enum PublikEmbedTest {
    /// publik's request, as the page makes it: publik-signin://oauth?url=encodeURIComponent(<address>).
    static func request(_ address: String) -> URL {
        var allowed = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789")
        allowed.insert(charactersIn: "-_.!~*'()") // encodeURIComponent keeps these
        return URL(string: "publik-signin://oauth?url=" + address.addingPercentEncoding(withAllowedCharacters: allowed)!)!
    }

    static func main() {
        var failures = 0
        func check(_ ok: Bool, _ what: String) {
            print("\(ok ? "OK  " : "FAIL") \(what)")
            if !ok { failures += 1 }
        }

        // 1. The embedded page asks publik for the Google and GitHub buttons.
        check(PublikEmbed.sheetCallback == "kneecap://publik-signin-done", "the cb address is kneecap://publik-signin-done")
        check(PublikEmbed.sheetCallback.range(of: "^[a-z][a-z0-9+.-]{1,40}://publik-signin-done$", options: .regularExpression) != nil,
              "the cb address has the form publik accepts (SHEET_CALLBACK_RE)")
        let claim = URL(string: "https://publikhq.com/embed/claim/ABCD-2345")!
        let page = PublikEmbed.withSignInSheet(claim)
        check(page.absoluteString == "https://publikhq.com/embed/claim/ABCD-2345?signin=sheet&cb=kneecap://publik-signin-done",
              "the sign-in page gets signin=sheet&cb=kneecap://publik-signin-done (\(page.absoluteString))")
        let items = URLComponents(url: page, resolvingAgainstBaseURL: false)?.queryItems ?? []
        check(items.first(where: { $0.name == "cb" })?.value == "kneecap://publik-signin-done", "publik reads cb as kneecap://publik-signin-done")
        check(PublikEmbed.isClaim(page) && !PublikEmbed.isDone(page), "the page is still publik's /embed/claim page")
        let again = PublikEmbed.withSignInSheet(URL(string: "https://publikhq.com/embed/claim/ABCD-2345?ref=app&signin=popup&cb=x")!)
        let names = (URLComponents(url: again, resolvingAgainstBaseURL: false)?.queryItems ?? []).map { "\($0.name)=\($0.value ?? "")" }
        check(names == ["ref=app", "signin=sheet", "cb=kneecap://publik-signin-done"], "other query items stay; an old signin or cb is replaced (\(names))")

        // 2. The page's request opens only publik's sign-in window.
        let popup = "https://publikhq.com/signin-popup?provider=google&code=ABCD-2345&n=" + String(repeating: "ab", count: 32)
            + "&cb=kneecap%3A%2F%2Fpublik-signin-done"
        check(PublikEmbed.isSheetRequest(request(popup)), "publik-signin://oauth?url=… is a sheet request")
        check(PublikEmbed.sheetURL(from: request(popup))?.absoluteString == popup, "the sheet opens publik's /signin-popup page (Google)")
        check(PublikEmbed.sheetURL(from: request(popup.replacingOccurrences(of: "google", with: "github"))) != nil,
              "the sheet opens publik's /signin-popup page (GitHub)")
        check(!PublikEmbed.isSheetRequest(URL(string: "https://publikhq.com/signin-popup?x=1")!), "an https page is not a sheet request")

        // 3. Every other address is refused: no sheet opens.
        let refused = [
            "https://evil.example/signin-popup?provider=google",
            "https://publikhq.com.evil.example/signin-popup?provider=google",
            "https://publikhq.com@evil.example/signin-popup?provider=google",
            "https://user@publikhq.com/signin-popup?provider=google",
            "https://user:pw@publikhq.com/signin-popup?provider=google",
            "http://publikhq.com/signin-popup?provider=google",
            "https://publikhq.com:8443/signin-popup?provider=google",
            "https://PUBLIKHQ.COM/signin-popup?provider=google",
            "https://publikhq.com/signin-popup",
            "https://publikhq.com/signin-popup/../wallet?x=1",
            "https://publikhq.com/signin-popupx?provider=google",
            "https://publikhq.com/wallet?next=/signin-popup?provider=google",
            "https://publikhq.com/embed/claim/ABCD-2345",
            "https://accounts.google.com/o/oauth2/auth?client_id=x",
            "javascript:alert(1)",
            "kneecap://publik-signin-done",
            "https://publikhq.com/signin-popup?provider=google x",
            "",
        ]
        for address in refused {
            check(PublikEmbed.sheetURL(from: request(address)) == nil, "refused: \(address.isEmpty ? "(empty)" : address)")
        }
        let good = "https://publikhq.com/signin-popup?provider=google&n=1"
        check(PublikEmbed.sheetURL(from: URL(string: "publik-signin://other?url=" + good)!) == nil, "refused: publik-signin://other")
        check(PublikEmbed.sheetURL(from: URL(string: "https://publikhq.com/oauth?url=" + good)!) == nil, "refused: not a publik-signin: request")
        check(PublikEmbed.sheetURL(from: URL(string: "publik-signin://oauth?url=\(good)&url=https://evil.example/")!) == nil, "refused: two url items")
        check(PublikEmbed.sheetURL(from: URL(string: "publik-signin://oauth")!) == nil, "refused: no url item")

        // 4. The start and end pages did not change.
        check(PublikEmbed.isClaim(claim), "the view still starts on https://publikhq.com/embed/claim/<code>")
        check(PublikEmbed.isDone(URL(string: "https://publikhq.com/embed/done?app=kneecap")!), "the view still ends at /embed/done")

        print(failures == 0 ? "publik-embed-test: all checks passed" : "publik-embed-test: \(failures) check(s) failed")
        exit(failures == 0 ? 0 : 1)
    }
}
