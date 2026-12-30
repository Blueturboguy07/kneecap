import { afterEach, beforeEach, expect, test } from "bun:test";
import type { EditorCore } from "@/core";
import { AudioManager } from "../audio-manager";

// The first Play tap made the audio context: 110 ms with no new picture in Chrome (the Android engine).

const realWindow = (globalThis as { window?: unknown }).window;
let made = 0;
let calls: string[] = [];
/** The state changes later than the call, as in the new Chrome. */
let isLate = false;

class FakeContext {
	state = "running";
	sampleRate = 48_000;
	destination = {};
	constructor() {
		made++;
	}
	node = () => ({ gain: {}, connect() {}, threshold: {}, knee: {}, ratio: {}, attack: {}, release: {}, start() {} });
	createGain = this.node;
	createAnalyser = this.node;
	createDynamicsCompressor = this.node;
	createWaveShaper = this.node;
	createBufferSource = this.node;
	createBuffer = () => ({});
	suspend = async () => {
		calls.push("suspend");
		if (!isLate) this.state = "suspended";
	};
	resume = async () => {
		calls.push("resume");
		this.state = "running";
	};
}

function manager({ isPlaying = false } = {}): AudioManager {
	const listen = () => () => {};
	const editor = {
		playback: { getVolume: () => 1, getIsPlaying: () => isPlaying, subscribe: listen, onSeek: listen },
		timeline: { subscribe: listen },
		media: { subscribe: listen },
	};
	// eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- a stand-in with only what the test needs
	return new AudioManager(editor as unknown as EditorCore);
}

beforeEach(() => {
	made = 0;
	calls = [];
	isLate = false;
	Object.assign(globalThis, { window: { AudioContext: FakeContext } });
});
afterEach(() => {
	Object.assign(globalThis, { window: realWindow });
});

test("the audio context is there and stopped before the first Play tap, and the tap starts it", () => {
	const audio = manager();
	audio.warmUp();
	expect(made).toBe(1);
	expect(calls).toEqual(["suspend"]);

	audio.unlock(); // the Play tap
	expect(made).toBe(1);
	expect(calls).toEqual(["suspend", "resume"]);

	audio.warmUp();
	expect(calls).toEqual(["suspend", "resume"]);
});

test("a warm-up that comes after the Play tap does not stop the sound", () => {
	manager({ isPlaying: true }).warmUp();
	expect(calls).toEqual([]);
});

test("a Play tap directly after the warm-up starts the sound, also when the context does not say yet that it stops", () => {
	isLate = true;
	const audio = manager();
	audio.warmUp();
	audio.unlock();
	expect(calls).toEqual(["suspend", "resume"]);
});

test("out of the editor the sound output is free, and the next Play tap takes it again", () => {
	const audio = manager();
	audio.rest(); // no film played: there is nothing to stop
	expect(made).toBe(0);
	audio.unlock();
	calls = [];
	audio.rest();
	audio.unlock();
	expect(calls).toEqual(["suspend", "resume"]);
});
