/**
 * The bug button and the page "Report a Bug" (1.0.13): the button on each page, the way from the menu of the
 * app's icon and from the native screens, and no private text in a report.
 */
import "../src/publik/publik-report.js";
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const read = (path: string) => readFileSync(join(import.meta.dir, "../../..", path), "utf8");
const APP = "apps/mobile/src/";
const IOS = "apps/mobile/ios/App/App/";
const ANDROID = "apps/mobile/android/app/src/main/";

describe("Report a Bug", () => {
	it("each page has the button", () => {
		for (const [file, page] of [
			["app/app-root.tsx", "Projects"],
			["app/app-root.tsx", "Editor"],
			["app/settings-screen.tsx", "Settings"],
			["app/licenses-screen.tsx", "Licenses"],
			["app/crash-screen.tsx", "Error page"],
		] as const) {
			expect(read(APP + file)).toContain(`<BugButton page="${page}" />`);
		}
		expect(read(IOS + "FirstRunView.swift")).toContain('.accessibilityLabel("Report a Bug")');
		expect(read(ANDROID + "res/layout/activity_first_run.xml")).toContain("@string/publik_report_a_bug");
		// The button lies in the padding: without this, Android cuts off a part of it.
		expect(read(ANDROID + "res/layout/activity_first_run.xml")).toContain('android:clipToPadding="false"');
	});

	it("the page may call publik, and nothing else outside the app", () => {
		expect(read(APP + "publik/publik-report.js")).toContain('const APP_SLUG = "kneecap"');
		const policy = /connect-src ([^"]+)"/.exec(read("apps/mobile/index.html"))?.[1] ?? "";
		expect(policy.split(" ").filter((host) => host.includes("."))).toEqual([
			"https://appassets.androidplatform.net",
			"capacitor://appassets.androidplatform.net",
			"https://publikhq.com",
		]);
	});

	it("the menu of the app's icon has it on both phones", () => {
		expect(read(IOS + "Info.plist")).toMatch(/UIApplicationShortcutItemTitle<\/key>\s*<string>Report a Bug</);
		const scene = read(IOS + "SceneDelegate.swift");
		expect(scene).toContain("performActionFor shortcutItem");
		expect(scene).toContain("connectionOptions.shortcutItem != nil");
		// The launcher activity needs the menu, not MainActivity.
		const launcher = /<activity\s+android:name="\.FirstRunActivity"[\s\S]*?<\/activity>/.exec(read(ANDROID + "AndroidManifest.xml"))?.[0];
		expect(launcher).toContain("android.app.shortcuts");
		for (const native of [IOS + "PublikGatePlugin.swift", ANDROID + "java/dev/kneecap/app/PublikGatePlugin.kt"]) {
			expect(read(native)).toMatch(/notifyListeners\("report", .*true\)/);
		}
	});

	it("names of files, folders and projects do not go into a report", () => {
		expect(PublikReport.clean('Export failed: could not write /var/mobile/Containers/Data/Trip to Rome.mp4')).not.toMatch(/Rome|var/);
		expect(PublikReport.clean('No project "Anna and Tom" at file:///private/var/a/IMG_0042.MOV')).not.toMatch(/Anna|IMG/);
	});
});
