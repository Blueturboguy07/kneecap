import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";

const code = (path: string) => readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");

describe("one draw for each film frame", () => {
	it("the timeline reads the engine clock while the film plays and does not copy it into its state", () => {
		const view = code("packages/mobile-ui/src/components/timeline/timeline-view.tsx");
		// The copy (an effect that set the state from playbackTimeSec) made a second draw of the
		// timeline for each step: 361 draws for 180 film frames.
		expect(view).not.toMatch(/set\w+\(playbackTimeSec\)/);
		expect(view).toContain("const currentTimeSec = followTimeSec ?? scrubTimeSec;");
	});
});

describe("the Stickers panel does not stop the app at its first open", () => {
	it("a tile loads its image only when it comes on the screen", () => {
		// `loading` before `src`: React sets them in this order.
		expect(code("packages/mobile-ui/src/components/thumbnail-grid.tsx")).toMatch(/<img loading="lazy"[^>]* src=/);
	});
});

describe("the first Play tap", () => {
	it("the editor makes the audio context before it", () => {
		expect(code("packages/mobile-ui/src/components/editor/editor-shell.tsx")).toContain("editor.audio.warmUp()");
	});
});

describe("the editor closes", () => {
	it("the film and its sound stop, and the sound output is free", () => {
		const shell = code("packages/mobile-ui/src/components/editor/editor-shell.tsx");
		expect(shell).toMatch(/\(\) => \(\) => \{\s*editor\.playback\.pause\(\);\s*editor\.audio\.rest\(\);/);
	});
});
