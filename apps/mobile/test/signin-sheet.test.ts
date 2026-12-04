/**
 * 1.0.11: "Continue with Google" and "Continue with GitHub" in the sign-in (founder, Dec 4 2026).
 *
 * Google and GitHub refuse to sign in inside an app's web view. publik's embedded page shows the two buttons
 * when the app asks with `?signin=sheet&cb=<scheme>://publik-signin-done`. A press moves the page to
 * `publik-signin://oauth?url=<address>`; the app cancels that move and opens the address in the system sign-in
 * sheet (ASWebAuthenticationSession), only when it is publik's /signin-popup page. publik's Continue in the
 * sheet moves to the cb address, which ends the sheet. The page in the app's view finishes by itself.
 *
 * These checks read the shipped files with the comments taken out. The address rules themselves run as Swift
 * in CI (apps/mobile/scripts/publik-embed-test.swift, the iOS job of mobile-ci.yml).
 *
 * Run: bun test apps/mobile/test
 */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const REPO = join(import.meta.dir, "../../..");
const IOS_PLUGIN = "apps/mobile/ios/App/App/PublikGatePlugin.swift";
const IOS_PLIST = "apps/mobile/ios/App/App/Info.plist";
const ANDROID_PLUGIN = "apps/mobile/android/app/src/main/java/dev/kneecap/app/PublikGatePlugin.kt";
const HOST = "packages/native-bridge/src/publik-host.ts";

/** The code of a file without its comments (block comments and line comments). */
function codeOf(text: string): string {
	return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");
}
function raw(path: string): string {
	return readFileSync(join(REPO, path), "utf8");
}
function code(path: string): string {
	return codeOf(raw(path));
}
/** The text from `start` up to (not including) the next `end` after it. */
function between(text: string, start: string, end: string): string {
	const from = text.indexOf(start);
	expect(from).toBeGreaterThanOrEqual(0);
	const to = text.indexOf(end, from + start.length);
	expect(to).toBeGreaterThan(from);
	return text.slice(from, to);
}

/** publik's rule for the cb address (lib/embed/paths.ts SHEET_CALLBACK_RE). */
const SHEET_CALLBACK_RE = /^(?!https?:|javascript:|data:|file:)[a-z][a-z0-9+.-]{1,40}:\/\/publik-signin-done$/;

describe("1.0.11: iOS asks publik for the Google and GitHub buttons", () => {
	const swift = code(IOS_PLUGIN);
	const embed = between(swift, "enum PublikEmbed {", "final class PublikSignInViewController");

	it("the sign-in page gets signin=sheet and cb=kneecap://publik-signin-done", () => {
		expect(embed).toContain('static let sheetCallbackScheme = "kneecap"');
		expect(embed).toContain('static let sheetCallback = "\\(sheetCallbackScheme)://publik-signin-done"');
		expect(SHEET_CALLBACK_RE.test("kneecap://publik-signin-done")).toBe(true);
		const withSheet = between(embed, "static func withSignInSheet(_ url: URL) -> URL {", "static func isSheetRequest(");
		expect(withSheet).toContain('URLQueryItem(name: "signin", value: "sheet")');
		expect(withSheet).toContain('URLQueryItem(name: "cb", value: sheetCallback)');
		expect(withSheet).toContain('.filter { $0.name != "signin" && $0.name != "cb" }');
		const open = between(swift, "@objc func openSignIn(_ call: CAPPluginCall) {", "@objc func openBrowser(");
		expect(open).toContain("PublikEmbed.isClaim(url) else {");
		expect(open).toContain("PublikSignInViewController(url: PublikEmbed.withSignInSheet(url))");
	});

	it("the app registers its own URL scheme kneecap (the cb address ends the sheet)", () => {
		const plist = raw(IOS_PLIST);
		const types = between(plist, "<key>CFBundleURLTypes</key>", "</dict>\n\t</array>");
		expect(types).toContain("<string>kneecap</string>");
		expect(types).not.toContain("kneecap-spike"); // the developer scheme stays Debug only (build phase)
		expect(raw("apps/mobile/scripts/check-ios-app.sh")).toContain("has_app_scheme || bad");
	});

	it("the sheet opens only on https://publikhq.com/signin-popup?…, from a publik-signin://oauth?url=… request", () => {
		expect(embed).toContain('static let sheetPagePrefix = "https://\\(host)/signin-popup?"');
		expect(embed).toContain('url.scheme?.lowercased() == "publik-signin"');
		const rule = between(embed, "static func sheetURL(from request: URL) -> URL? {", "\n    }\n");
		expect(rule).toContain('request.host?.lowercased() == "oauth"');
		expect(rule).toContain('items.filter { $0.name == "url" }');
		expect(rule).toContain("values.count == 1");
		expect(rule).toContain("text.hasPrefix(sheetPagePrefix)");
		expect(rule).toContain('url.scheme == "https", url.host == host, url.port == nil');
		expect(rule).toContain("url.user == nil, url.password == nil");
		expect(rule).toContain('url.path == "/signin-popup"');
		expect(rule).toContain("else { return nil }");
	});
});

describe("1.0.11: the view stops the publik-signin:// move and opens only publik's page in the sign-in sheet", () => {
	const swift = code(IOS_PLUGIN);
	const view = swift.slice(swift.indexOf("final class PublikSignInViewController"));
	const policy = between(view, "decidePolicyFor navigationAction", "func webView(_ webView: WKWebView, didStartProvisionalNavigation");

	it("decidePolicyFor cancels every publik-signin: move first, and opens the sheet only for the main frame and a good address", () => {
		const sheetPart = between(policy, "if PublikEmbed.isSheetRequest(url) {", "let scheme = url.scheme");
		expect(sheetPart.indexOf("decisionHandler(.cancel)")).toBeGreaterThanOrEqual(0);
		expect(sheetPart.indexOf("decisionHandler(.cancel)")).toBeLessThan(sheetPart.indexOf("openSheet(page)"));
		expect(sheetPart).toContain("navigationAction.targetFrame?.isMainFrame == true, let page = PublikEmbed.sheetURL(from: url) { openSheet(page) }");
		expect(sheetPart).toContain("return");
		expect(sheetPart).not.toContain(".allow");
		// The check comes before the https rule (publik-signin: is not https, but it must reach the sheet check).
		expect(policy.indexOf("PublikEmbed.isSheetRequest(url)")).toBeLessThan(policy.indexOf('if scheme == "https" {'));
	});

	it("ASWebAuthenticationSession: made only in openSheet, callback scheme kneecap, shared Safari sign-in, the view's window", () => {
		const openSheet = between(view, "private func openSheet(_ page: URL) {", "private func cancelSheet() {");
		const made = [...view.matchAll(/ASWebAuthenticationSession\(/g)].length;
		expect(made).toBe(2); // the two inits (iOS 17.4 callback, and the older callbackURLScheme)
		expect([...openSheet.matchAll(/ASWebAuthenticationSession\(/g)].length).toBe(2);
		expect(openSheet).toContain("ASWebAuthenticationSession.Callback.customScheme(PublikEmbed.sheetCallbackScheme)");
		expect(openSheet).toContain("callbackURLScheme: PublikEmbed.sheetCallbackScheme");
		expect(openSheet).toContain("session.prefersEphemeralWebBrowserSession = false");
		expect(openSheet).not.toContain("prefersEphemeralWebBrowserSession = true");
		expect(openSheet).toContain("session.presentationContextProvider = self");
		expect(openSheet).toContain("session.start()");
		expect(view).toContain("ASWebAuthenticationPresentationContextProviding");
		expect(between(view, "func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {", "\n    }\n")).toContain("view.window");
		// openSheet runs only from the policy check above.
		expect([...view.matchAll(/openSheet\(/g)].length).toBe(2); // its definition and the one call
	});

	it("the end of the sheet (Continue or Cancel) changes nothing in the view; the page goes on by itself", () => {
		const onEnd = between(view, "let onSheetEnd: ASWebAuthenticationSession.CompletionHandler = {", "let session: ASWebAuthenticationSession");
		expect(onEnd).not.toMatch(/finish\(|onEnd\(|webView|load\(|dismiss\(/);
		expect(onEnd).toContain("self.sheet = nil");
	});

	it("when the view ends while a sheet is open, the sheet closes first", () => {
		const finish = between(view, "func finish(_ result: Result) {", "private func openSheet(");
		expect(finish).toContain("cancelSheet()");
		expect(finish.indexOf("cancelSheet()")).toBeLessThan(finish.indexOf("presenter.dismiss(animated: true) { onEnd(result) }"));
		const cancel = between(view, "private func cancelSheet() {", "func presentationAnchor(");
		expect(cancel).toContain("open?.cancel()");
	});

	it("the sign-in still never hands a URL to another app", () => {
		expect(view).not.toMatch(/UIApplication|openURL|SFSafariViewController|\.open\(/);
		expect(between(swift, "@objc func openSignIn(_ call: CAPPluginCall) {", "@objc func openBrowser(")).not.toMatch(/ASWebAuthenticationSession|SFSafariViewController|UIApplication/);
	});
});

describe("1.0.11: Android keeps the old sign-in page (no sheet)", () => {
	it("Android asks for no buttons and handles no publik-signin: move; its view stays https-only in itself", () => {
		const kt = code(ANDROID_PLUGIN);
		expect(kt).not.toContain("signin=sheet");
		expect(kt).not.toContain("publik-signin");
		const host = code(HOST);
		expect(host).not.toContain("signin=sheet");
		expect(code("apps/mobile/src/publik/publik.ts")).not.toContain("signin=sheet");
	});
});

describe("1.0.11: one version everywhere", () => {
	it("iOS, Android and the publik gate say 1.0.11, build 12", () => {
		const pbx = raw("apps/mobile/ios/App/App.xcodeproj/project.pbxproj");
		expect([...pbx.matchAll(/MARKETING_VERSION = ([0-9.]+);/g)].map((m) => m[1])).toEqual(["1.0.11", "1.0.11"]);
		expect([...pbx.matchAll(/CURRENT_PROJECT_VERSION = (\d+);/g)].map((m) => m[1])).toEqual(["12", "12"]);
		const gradle = raw("apps/mobile/android/app/build.gradle");
		expect(/versionCode (\d+)/.exec(gradle)?.[1]).toBe("12");
		expect(/versionName "([^"]+)"/.exec(gradle)?.[1]).toBe("1.0.11");
		expect(raw("apps/mobile/src/publik/publik.ts")).toContain('export const APP_VERSION = "1.0.11";');
	});
});
