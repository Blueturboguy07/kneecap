import { afterEach, beforeEach, expect, test } from "bun:test";
import type { EditorCore } from "@/core";
import { PlaybackManager } from "../playback-manager";
import { mediaTimeFromSeconds, TICKS_PER_SECOND } from "@/wasm";

// A 60 Hz screen. Each refresh calls the app a little late, not always the same.
const REFRESH_MS = 1000 / 60;
const LATE_MS = [0.2, 1.6, 0.4, 2.4, 0.1, 1.2, 0.9];
const real = { raf: globalThis.requestAnimationFrame, caf: globalThis.cancelAnimationFrame, now: performance.now };
let now = 0;
let next: ((time: number) => void) | null = null;

beforeEach(() => {
	performance.now = () => now;
	globalThis.requestAnimationFrame = (callback) => {
		next = callback;
		return 1;
	};
	globalThis.cancelAnimationFrame = () => {
		next = null;
	};
});
afterEach(() => {
	performance.now = real.now;
	globalThis.requestAnimationFrame = real.raf;
	globalThis.cancelAnimationFrame = real.caf;
});

/** The film frame on the screen after each of 60 refreshes; the Play tap comes `tapMs` after a refresh. */
function play({ fps, tapMs }: { fps: number; tapMs: number }): number[] {
	const duration = mediaTimeFromSeconds({ seconds: 10 });
	const editor = {
		timeline: { getTotalDuration: () => duration },
		project: { getActive: () => ({ settings: { fps: { numerator: fps, denominator: 1 } } }) },
	};
	// eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- a stand-in with only what the test needs
	const playback = new PlaybackManager(editor as unknown as EditorCore);
	now = 1000 + tapMs;
	playback.play();
	const frames: number[] = [];
	for (let refresh = 1; refresh <= 60; refresh++) {
		const time = 1000 + refresh * REFRESH_MS;
		now = time + (LATE_MS[refresh % LATE_MS.length] ?? 0);
		next?.(time);
		frames.push(Math.round((playback.getCurrentTime() / TICKS_PER_SECOND) * fps));
	}
	return frames;
}

for (const fps of [60, 30]) {
	test(`a ${fps} fps film shows each frame for ${60 / fps} refresh(es), wherever the Play tap comes`, () => {
		for (let tapMs = 0; tapMs < REFRESH_MS; tapMs++) {
			const expected = Array.from({ length: 60 }, (_, index) => Math.round((index * fps) / 60 + 0.01));
			expect(play({ fps, tapMs })).toEqual(expected);
		}
	});
}
