/**
 * Updates inside the Android app: what the phone hears, and that each part has its place. The rules of the file
 * itself are in PublikUpdateTest.kt. Also here: the words of the empty home page and its button are the same.
 */
import { afterAll, describe, expect, it, mock } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const read = (path: string) => readFileSync(join(import.meta.dir, "../../..", path), "utf8");
const ANDROID = "apps/mobile/android/app/src/main/";

describe("updates on Android", () => {
	it("the phone hears that it may close the app only when nothing waits", async () => {
		const heard: string[] = [];
		const phone = {
			act: async ({ what }: { what: string }) => { heard.push(what); return {}; },
			free: async ({ free }: { free: boolean }) => { heard.push(free ? "free" : "not free"); },
			addListener: async () => ({}),
		};
		mock.module("@kneecap/native-bridge/update", () => ({ updatePhone: phone }));
		const hears: Record<string, () => void> = {};
		const before = globalThis.document;
		globalThis.document = { addEventListener: (type: string, f: () => void) => { hears[type] = f; } } as unknown as Document;
		afterAll(() => {
			globalThis.document = before;
			mock.module("@kneecap/native-bridge/update", () => ({ updatePhone: null }));
		});
		// A copy of its own: another test may have loaded the module, with no phone.
		const own = "../src/publik/update?android";
		const { sayFree } = (await import(own)) as typeof import("../src/publik/update");
		const report = PublikReport.busy;
		let writes = false;
		PublikReport.busy = () => writes;
		sayFree(true);
		sayFree(true);
		writes = true;
		hears.focusin!();
		writes = false;
		hears.click!();
		sayFree(false);
		PublikReport.busy = report;
		expect(heard).toEqual(["state", "free", "not free", "free", "not free"]);
	});

	it("the app starts the updates, and Android's answer reaches it", () => {
		const manifest = read(ANDROID + "AndroidManifest.xml");
		expect(manifest).toContain('android:name=".KneecapApplication"');
		expect(manifest).toContain('<receiver android:name=".PublikUpdate$Answer" android:exported="false" />');
		for (const right of ["INTERNET", "ACCESS_NETWORK_STATE", "REQUEST_INSTALL_PACKAGES", "UPDATE_PACKAGES_WITHOUT_USER_ACTION"]) {
			expect(manifest).toContain(`android.permission.${right}"`);
		}
		expect(read(ANDROID + "java/dev/kneecap/app/KneecapApplication.java")).toContain('PublikUpdate.start(this, "kneecap")');
	});
});

it("the empty home page names the button as the button does", () => {
	const home = read("apps/mobile/src/app/app-root.tsx");
	const name = '+ New<span className="kc-home__new-more"> project</span>';
	expect(home).toContain(`tap “${name}” to start editing.`);
	expect(home.split(name)).toHaveLength(3);
});
