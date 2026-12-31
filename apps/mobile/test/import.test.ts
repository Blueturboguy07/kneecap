// Report 7f9908ca, "Cannot import video or photos": the parts of the import that `bun test` cannot run (Swift, React).
// The words of a failed import: packages/editor-core/src/media/__tests__/native-import.test.ts.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const read = (path: string) => readFileSync(join(import.meta.dir, "../../..", path), "utf8");
const media = read("apps/mobile/ios/App/App/NativeBridgePlugin+Media.swift");

describe("import from Photos on the iPhone", () => {
	test("a swipe that closes the picker answers the page, like Cancel", () => {
		expect(media).toContain("picker.presentationController?.delegate = coordinator");
		const dismissed = media.split("func presentationControllerDidDismiss(")[1]?.split("func picker(")[0] ?? "";
		expect(dismissed).toContain('call.resolve(["handles": []])');
		expect(dismissed).toContain("onFinished()");
	});

	test("each way to import shows why something did not come in", () => {
		expect(read("packages/mobile-ui/src/components/editor/editor-shell.tsx")).toContain("onFault: reportChromeError");
		expect(read("apps/mobile/src/app/app-root.tsx")).toContain("onFault: onImportFault");
		expect(read("packages/mobile-ui/src/components/panels/audio-panel.tsx")).toContain("setImportError(shownError(text))");
	});

	test("New project opens the picker first and makes the project only when something came in", () => {
		const app = read("apps/mobile/src/app/app-root.tsx");
		const body = app.split("const newProject = async () => {")[1]?.split("\n	};")[0] ?? "";
		const order = ["loadPickedMedia(", "media.assets.length === 0", "return;", "createNewProject(", "placeLoadedMedia(", "onOpenEditor("];
		const places = order.map((word) => body.indexOf(word));
		expect(places).not.toContain(-1);
		expect(places).toEqual([...places].sort((a, b) => a - b));
	});

	test("Start with text makes a project without a photo or film and opens its text for typing", () => {
		const app = read("apps/mobile/src/app/app-root.tsx");
		const body = app.split("const startWithText = async () => {")[1]?.split("\n	};")[0] ?? "";
		const order = ["createNewProject(", 'insertTextElement({ editor, content: "Your text" })', "onOpenEditor({ isNew: true, typeText: true })"];
		const places = order.map((word) => body.indexOf(word));
		expect(places).not.toContain(-1);
		expect(places).toEqual([...places].sort((a, b) => a - b));
		expect(body).not.toContain("loadPickedMedia");
		expect(read("packages/mobile-ui/src/components/panels/text-panel.tsx")).toContain("if (typeAtOnce) words.current?.select();");
	});

	test("the iPhone app loads the page again until the code of the page says that it runs", () => {
		// The class itself runs in scripts/page-watch-test.swift (Mobile CI).
		const scene = read("apps/mobile/ios/App/App/SceneDelegate.swift");
		const name = /userContentController\.add\(self, name: "(\w+)"\)/.exec(scene)?.[1];
		expect(name).toBeString();
		expect(scene).toContain("pageWatch = PageWatch(webView: webView, url: url)");
		const main = read("apps/mobile/src/main.ts");
		expect(main).toContain(`messageHandlers?.${name}?.postMessage(`);
		expect(main.indexOf(`messageHandlers?.${name}`)).toBeLessThan(main.indexOf("async function boot()"));
	});

	test("the ids of the files are asked at the start, before an import can begin", () => {
		const mount = read("apps/mobile/src/app/app-root.tsx").split("export function mountApp()")[1] ?? "";
		expect(mount.indexOf("bridge.listMedia?.()")).toBeGreaterThan(0);
		expect(mount.indexOf("bridge.listMedia?.()")).toBeLessThan(mount.indexOf("createRoot(container)"));
	});

	test('the "+" of the timeline stays on the screen beside a long clip', () => {
		const css = read("packages/mobile-ui/src/components.css");
		expect(css.split(".cc-timeline__add-clip {")[1]?.split("}")[0]).toContain("position: sticky");
		// It comes after the tracks: the square between two clips does not lie on the "+".
		const view = read("packages/mobile-ui/src/components/timeline/timeline-view.tsx");
		expect(view.indexOf("cc-timeline__add-clip-lane")).toBeGreaterThan(view.indexOf("<TimelineTrackRow"));
	});
});
