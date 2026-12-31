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

	it("the step comes on the home page, after the native first-run screen", () => {
		expect(read(APP + "app/app-root.tsx")).toContain("PublikReport.step({ ready: () => phone.firstRunOver && quiet.current })");
		expect(read(APP + "main.ts")).toContain("phone.firstRunOver = true");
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

	it("the keyboard of an iPhone does not cover Send Report", () => {
		const code = /const keyboard = \(\) => \{([\s\S]*?)\n    \}\n/.exec(read(APP + "publik/publik-report.js"))?.[1] ?? "";
		const set: Record<string, string> = {};
		// The numbers of an iPhone 17 with the keyboard for the email field: iOS moved the page up by 265.
		new Function("view", "innerHeight", "document", "dialog", "mail", code)(
			{ scale: 1, offsetTop: 265, height: 498 },
			609,
			{ documentElement: { clientHeight: 874 } },
			{ style: { setProperty: (name: string, value: string) => { set[name] = value; } } },
			{ matches: () => false },
		);
		expect(set).toEqual({ "--pr-pan": "265px", "--pr-keys": "111px" });
	});

	it("a phone that cannot draw for a moment does not lose the page", () => {
		// iOS 18, first start: the color check got an error from its canvas. The page closed, and the crash screen with the same button too: all black.
		const code = /function light\(color\) \{([\s\S]*?)\n  \}\n/.exec(read(APP + "publik/publik-report.js"))?.[1] ?? "";
		const light = new Function("color", "el", `let probe; ${code}`);
		const broken = () => { throw new Error("no canvas"); };
		expect(light("rgb(255, 255, 255)", broken)).toBeCloseTo(255);
		expect(light("rgba(10, 10, 10, 0.9)", broken)).toBeCloseTo(10);
		expect(light("rgba(0, 0, 0, 0)", broken)).toBeNull();
		expect(light("oklch(0.7 0.1 200)", broken)).toBeNull();
		expect(light("color(srgb 1 1 1)", () => ({ getContext: () => null }))).toBeNull();
		expect(read(APP + "publik/bug-button.tsx")).toMatch(/try \{\s*return PublikReport\.mount\(/);
	});

	it("names of files, folders and projects do not go into a report", () => {
		expect(PublikReport.clean('Export failed: could not write /var/mobile/Containers/Data/Trip to Rome.mp4')).not.toMatch(/Rome|var/);
		expect(PublikReport.clean('No project "Anna and Tom" at file:///private/var/a/IMG_0042.MOV')).not.toMatch(/Anna|IMG/);
	});
});
