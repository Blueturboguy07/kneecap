/// <reference types="bun" />

import { describe, expect, mock, test } from "bun:test";

// A film of 30 frames a second. Each frame says its own time.
let open = 0;
mock.module("mediabunny", () => ({
	ALL_FORMATS: [],
	BlobSource: class {},
	UrlSource: class {},
	Input: class {
		async getPrimaryVideoTrack() {
			return { canDecode: async () => true };
		}
		dispose() {}
	},
	CanvasSink: class {
		async *canvases(start: number) {
			open++;
			try {
				for (let i = Math.floor(start * 30 + 1e-6); i < 300; i++) {
					await Bun.sleep(1);
					yield { canvas: {}, timestamp: i / 30, duration: 1 / 30 };
				}
			} finally {
				open--;
			}
		}
	},
}));

const { VideoCache } = await import("../service");

const file = new File(["film"], "film.mp4");

/** One picture of the preview: the times of the film it shows. */
async function picture({
	cache,
	times,
}: {
	cache: InstanceType<typeof VideoCache>;
	times: number[];
}): Promise<number[]> {
	const requests = new Map();
	const frames = await Promise.all(
		times.map((time) =>
			cache.getFrameAt({ mediaId: "film", file, time, requests }),
		),
	);
	cache.closeUnusedPlaces({ requests });
	return frames.map((frame) => Math.round((frame?.timestamp ?? -1) * 10) / 10);
}

describe("the same film two times in one picture", () => {
	test("a clip and a layer show their own times after each jump", async () => {
		const cache = new VideoCache();
		for (const at of [0.5, 1.5, 0.2, 1, 3, 0.1]) {
			expect(await picture({ cache, times: [at, at + 2] })).toEqual([
				at,
				at + 2,
			]);
		}
		expect(cache.getStats().totalSinks).toBe(2);
	});

	test("a clip and its own blurred background show the same frame and use one decoder", async () => {
		const cache = new VideoCache();
		for (const at of [0.5, 4, 1]) {
			expect(await picture({ cache, times: [at, at] })).toEqual([at, at]);
		}
		expect(cache.getStats().totalSinks).toBe(1);
	});

	test("the second decoder closes when the layer or the fade ends, and the clip goes on without a new start", async () => {
		const cache = new VideoCache();
		const before = open;
		await picture({ cache, times: [1, 5] });
		expect(open - before).toBe(2);
		expect(await picture({ cache, times: [5.1] })).toEqual([5.1]);
		await Bun.sleep(10);
		expect(open - before).toBe(1);
		expect(cache.getStats()).toMatchObject({ totalSinks: 1, activeSinks: 1 });
	});
});
