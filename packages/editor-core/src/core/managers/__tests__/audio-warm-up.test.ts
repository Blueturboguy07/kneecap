import { afterEach, beforeEach, expect, test } from "bun:test";
import type { EditorCore } from "@/core";
import { AudioManager } from "../audio-manager";

// The first Play tap made the audio context: 110 ms with no new picture in Chrome (the Android engine).

const realWindow = (globalThis as { window?: unknown }).window;
let made = 0;
let calls: string[] = [];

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
		this.state = "suspended";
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
