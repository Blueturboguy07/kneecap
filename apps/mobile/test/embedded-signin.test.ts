/**
 * 1.0.10: Sign in with publik runs INSIDE the app (founder, Dec 1 2026: no
 * browser and no system browser sheet may open for the sign-in).
 *
 * The gate's logic is tested in publik-gate.test.ts with a fake phone. These
 * checks read the shipped files with the comments taken out:
 *  - the native sign-in view on iOS (WKWebView) and Android (WebView): it
 *    shows only publik's /embed/claim/<code> page, keeps nothing, loads only
 *    https pages, hands no URL to another app, and ends at /embed/done;
 *  - the seam (publik-host.ts): the sign-in goes to openSignIn, never to the
 *    in-app browser (openBrowser stays for Settings pages only);
 *  - the words of the sign-in screen;
 *  - the version of this release.
 *
 * Run: bun test apps/mobile/test
 */
import { beforeAll, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const REPO = join(import.meta.dir, "../../..");
const IOS_PLUGIN = "apps/mobile/ios/App/App/PublikGatePlugin.swift";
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

type Gate = typeof import("../src/publik/publik");
let gate: Gate;
beforeAll(async () => {
	(globalThis as Record<string, unknown>).__PUBLIK_APP_TOKEN__ ??= "pat_gatetest";
	gate = await import("../src/publik/publik");
});

describe("1.0.10: the words of the sign-in screen", () => {
	it("say that the sign-in happens here and that no browser opens", () => {
		const screen = gate.gateScreen("sign_in", null);
		expect(screen).toMatchObject({
			title: "Sign in with publik",
			body: "This app uses your publik account. Tap Sign in with publik and sign in here. No browser opens.",
			note: null,
			buttons: [{ action: "sign_in", label: "Sign in with publik" }],
		});
		for (const sentence of screen.body.split(/(?<=\.)\s+/)) expect(sentence.split(/\s+/).length).toBeLessThanOrEqual(20);
		// No word of the old flow is left in the shipped gate.
		for (const path of ["apps/mobile/src/publik/publik.ts", "apps/mobile/src/publik/gate-ui.ts", "apps/mobile/src/app/settings-screen.tsx"]) {
			const text = code(path);
			expect(text).not.toContain("then sign in on the publik page");
			expect(text).not.toContain("Waiting for you to sign in");
			expect(text).not.toContain("This screen continues when you are signed in.");
			expect(text).not.toContain("in_app=1");
		}
	});
});

describe("1.0.10: iOS shows the sign-in in a WKWebView of the app", () => {
	const swift = code(IOS_PLUGIN);
	const view = swift.slice(swift.indexOf("final class PublikSignInViewController"));
	const embed = between(swift, "enum PublikEmbed {", "final class PublikSignInViewController");

	it("the plugin has openSignIn, which presents the app's own view for publik's /embed/claim page only", () => {
		expect(swift).toContain('CAPPluginMethod(name: "openSignIn", returnType: CAPPluginReturnPromise)');
		const open = between(swift, "@objc func openSignIn(_ call: CAPPluginCall) {", "@objc func openBrowser(");
		expect(open).toContain("PublikEmbed.isClaim(url) else {");
		expect(open).toContain("PublikSignInViewController(url: url)");
		expect(open).toContain('call.resolve(["result": result.rawValue])');
		expect(open).not.toMatch(/SFSafariViewController|UIApplication|openURL|ASWebAuthenticationSession/);
		// The old sign-in browser parts are gone.
		expect(swift).not.toMatch(/closeBrowser|browserTick|startBrowserTicks/);
		// The Safari sheet stays for the Settings pages only: one place makes it.
		expect([...swift.matchAll(/SFSafariViewController\(/g)].length).toBe(1);
		expect(between(swift, "@objc func openBrowser(", "public func safariViewControllerDidFinish(")).toContain("SFSafariViewController(url: url)");
	});

	it("the page addresses: https://publikhq.com/embed/claim/<code> to start, /embed/done to end", () => {
		expect(embed).toContain('static let host = "publikhq.com"');
		expect(embed).toContain('url.scheme?.lowercased() == "https" && url.host?.lowercased() == host');
		expect(embed).toContain('url.path.hasPrefix("/embed/claim/")');
		expect(embed).toContain('return url.path == "/embed/done" || url.path.hasPrefix("/embed/done/")');
	});

	it("the view keeps nothing, hands nothing to another app, loads only https, and opens new windows in itself", () => {
		expect(view).toContain("config.websiteDataStore = .nonPersistent()");
		expect(view).toContain("config.preferences.javaScriptCanOpenWindowsAutomatically = false");
		expect(view).toContain("config.dataDetectorTypes = []");
		expect(view).toContain("web.allowsLinkPreview = false");
		expect(view).not.toMatch(/UIApplication|openURL|SFSafariViewController|ASWebAuthenticationSession|\.open\(/);
		const policy = between(view, "decidePolicyFor navigationAction", "func webView(_ webView: WKWebView, didStartProvisionalNavigation");
		expect(policy).toContain('if scheme == "https" {');
		expect(policy).toContain('if !mainFrame && scheme == "about" { return decisionHandler(.allow) }');
		expect(policy).toContain("decisionHandler(.cancel)");
		const newWindow = between(view, "createWebViewWith configuration", "\n}\n");
		expect(newWindow).toContain("webView.load(navigationAction.request)");
		expect(newWindow).toContain("return nil");
	});

	it("the view ends with done at /embed/done and with closed at Close, once, after it is gone", () => {
		expect(view).toContain("if mainFrame && PublikEmbed.isDone(url) { reachedDone = true }");
		expect(view).toContain("if reachedDone || PublikEmbed.isDone(webView.url) { finish(.done) }");
		expect(view).toContain("@objc private func closeTapped() { finish(.closed) }");
		const finish = between(view, "func finish(_ result: Result) {", "func webView(_ webView: WKWebView, decidePolicyFor");
		expect(finish).toContain("guard let onEnd else { return }");
		expect(finish).toContain("self.onEnd = nil");
		expect(finish).toContain("presenter.dismiss(animated: true) { onEnd(result) }");
		expect(view).toContain('close.setTitle("Close", for: .normal)');
	});
});

describe("1.0.10: Android shows the sign-in in a WebView of the app", () => {
	const kt = code(ANDROID_PLUGIN);
	const dialog = kt.slice(kt.indexOf("class PublikSignInDialog("));

	it("the plugin has openSignIn, which shows the app's own view for publik's /embed/claim page only", () => {
		const open = between(kt, "fun openSignIn(call: PluginCall) {", "@PluginMethod");
		expect(open).toContain('if (url == null || !PublikSignInDialog.isEmbedClaim(url)) return call.reject(');
		expect(open).toContain("PublikSignInDialog(act, url)");
		expect(open).toContain('out.put("result", result)');
		expect(open).not.toMatch(/Intent|startActivity|customtabs/);
		expect(kt).not.toMatch(/closeBrowser|browserTick|browserOpen|startBrowserTicks/);
	});

	it("the view keeps nothing, hands nothing to another app, loads only https, and opens new windows in itself", () => {
		expect(dialog).not.toMatch(/Intent|startActivity|customtabs|ACTION_VIEW/);
		expect(dialog).toContain("setSupportMultipleWindows(false)");
		expect(dialog).toContain("javaScriptCanOpenWindowsAutomatically = false");
		expect(dialog).toContain("cacheMode = WebSettings.LOAD_NO_CACHE");
		expect(dialog).toContain("allowFileAccess = false");
		expect(dialog).toContain("CookieManager.getInstance().removeAllCookies(null)");
		expect(dialog).toContain("WebStorage.getInstance().deleteOrigin(ORIGIN)");
		const override = between(dialog, "override fun shouldOverrideUrlLoading(", "override fun onPageStarted(");
		expect(override).toContain('if (scheme == "https") {');
		expect(override).toContain("return false");
		expect(override).toContain('return !(scheme == "about" && !request.isForMainFrame)');
	});

	it("the page addresses and the end: /embed/claim to start, /embed/done gives done, Close and back give closed", () => {
		expect(dialog).toContain('private const val HOST = "publikhq.com"');
		expect(dialog).toContain('path.startsWith("/embed/claim/")');
		expect(dialog).toContain('(path == "/embed/done" || path.startsWith("/embed/done/"))');
		expect(dialog).toContain("if (reachedDone || isEmbedDone(url)) end(DONE)");
		expect(dialog).toContain("setOnClickListener { end(CLOSED) }");
		expect(dialog).toContain("dialog.setOnCancelListener { end(CLOSED) }");
		const end = between(dialog, "fun end(result: String) {", "\n\t}\n");
		expect(end).toContain("if (ended) return");
		expect(end).toContain("onEnd(this, result)");
	});
});

describe("1.0.10: the seam sends the sign-in to the app's view, never to a browser", () => {
	it("publik-host.ts: signIn calls openSignIn; openBrowser is only openUrl (Settings pages)", () => {
		const host = code(HOST);
		const native = between(host, "function createNativeHost(", "function webSignIn(");
		expect(between(native, "async signIn({ url }) {", "},")).toContain("PublikGatePlugin.openSignIn({ url })");
		expect([...native.matchAll(/openBrowser/g)].length).toBe(1);
		expect(between(native, "async openUrl({ url }) {", "},")).toContain("PublikGatePlugin.openBrowser({ url })");
		expect(host).not.toMatch(/closeBrowser|browserTick|onBrowserTick/);
		// The browser preview shows the page in a frame over the page, not in a new tab.
		const web = between(host, "function webSignIn(", "function createWebHost(");
		expect(web).toContain('document.createElement("iframe")');
		expect(web).not.toContain("window.open");
	});
});

describe("1.0.10: one version everywhere", () => {
	it("iOS, Android and the publik gate say 1.0.10, build 11", () => {
		const pbx = raw("apps/mobile/ios/App/App.xcodeproj/project.pbxproj");
		expect([...pbx.matchAll(/MARKETING_VERSION = ([0-9.]+);/g)].map((m) => m[1])).toEqual(["1.0.10", "1.0.10"]);
		expect([...pbx.matchAll(/CURRENT_PROJECT_VERSION = (\d+);/g)].map((m) => m[1])).toEqual(["11", "11"]);
		const gradle = raw("apps/mobile/android/app/build.gradle");
		expect(/versionCode (\d+)/.exec(gradle)?.[1]).toBe("11");
		expect(/versionName "([^"]+)"/.exec(gradle)?.[1]).toBe("1.0.10");
		expect(raw("apps/mobile/src/publik/publik.ts")).toContain('export const APP_VERSION = "1.0.10";');
	});
});
