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
		expect(read("packages/mobile-ui/src/components/panels/audio-panel.tsx")).toContain("setImportError(shownError(text))");
	});

	test('the "+" of the timeline stays on the screen beside a long clip', () => {
		const css = read("packages/mobile-ui/src/components.css");
		expect(css.split(".cc-timeline__add-clip {")[1]?.split("}")[0]).toContain("position: sticky");
		// It comes after the tracks: the square between two clips does not lie on the "+".
		const view = read("packages/mobile-ui/src/components/timeline/timeline-view.tsx");
		expect(view.indexOf("cc-timeline__add-clip-lane")).toBeGreaterThan(view.indexOf("<TimelineTrackRow"));
	});
});
