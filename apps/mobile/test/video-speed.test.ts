import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { loadTheRest } from "../../../packages/mobile-ui/src/components/thumbnail-grid";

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
	it("the tiles on the screen load first", () => {
		// `loading` before `src`: React sets them in this order.
		expect(code("packages/mobile-ui/src/components/thumbnail-grid.tsx")).toMatch(/<img loading="lazy"[^>]* src=/);
	});

	it("the others load after them in small steps, so that a fast scroll shows no grey tiles", async () => {
		const pictures = Array.from({ length: 20 }, () => ({ loading: "lazy" }));
		const loaded = () => pictures.filter((p) => p.loading === "eager").length;
		const grid = { querySelectorAll: () => pictures } as unknown as ParentNode;
		const stop = loadTheRest(grid);
		expect(loaded()).toBe(0);
		await Bun.sleep(75);
		expect(loaded()).toBeGreaterThan(0);
		expect(loaded()).toBeLessThan(20);
		await Bun.sleep(200);
		expect(loaded()).toBe(20);
		stop();
	});

	it("a closed panel loads no more", async () => {
		const pictures = [{ loading: "lazy" }];
		loadTheRest({ querySelectorAll: () => pictures } as unknown as ParentNode)();
		await Bun.sleep(80);
		expect(pictures[0].loading).toBe("lazy");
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
