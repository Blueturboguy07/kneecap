import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { EditorCore } from "@/core";
import { resetNotifier, setNotifier } from "@/core/notifications";
import type { Notification } from "@/core/notifications";
import { buildFixtureProject, buildFixtureScene } from "@/edl/__tests__/fixture";
import {
	buildMediaAssetFromNativeImport,
	importMediaFromNative,
	type NativeMediaHandle,
	type NativeMediaSource,
	type NativeProxyProgress,
} from "../native-import";

// --- buildMediaAssetFromNativeImport: pure, no EditorCore needed -----------

describe("buildMediaAssetFromNativeImport", () => {
	const handle: NativeMediaHandle = {
		id: "native-1",
		uri: "/sandbox/Media/native-1.mp4",
		kind: "video",
		fileName: "clip.mp4",
		sizeBytes: 827_678,
		durationMicros: 4_000_000,
		width: 960,
		height: 540,
		hasAudio: true,
		codec: "avc1",
		frameRate: { numerator: 30, denominator: 1 },
	};
	const doneProxy: NativeProxyProgress = {
		assetId: "native-1",
		stage: "done",
		fraction: 1,
		proxyUri: "/sandbox/Proxies/native-1.mp4",
		proxyWidth: 480,
		proxyHeight: 270,
		thumbnailUris: [
			"/sandbox/Thumbnails/native-1/thumb-000.jpg",
			"/sandbox/Thumbnails/native-1/thumb-001.jpg",
		],
	};
	const toPlaybackUri = (uri: string) => `capacitor://localhost/_capacitor_file_${uri}`;

	test("maps a done proxy to the right MediaAsset shape", () => {
		const asset = buildMediaAssetFromNativeImport({ handle, proxy: doneProxy, toPlaybackUri });

		expect(asset.name).toBe("clip.mp4");
		expect(asset.type).toBe("video");
		expect(asset.url).toBe("capacitor://localhost/_capacitor_file_/sandbox/Proxies/native-1.mp4");
		// Proxy dims win over source dims — that's what the webview will
		// actually be compositing against.
		expect(asset.width).toBe(480);
		expect(asset.height).toBe(270);
		expect(asset.duration).toBeCloseTo(4.0, 5);
		expect(asset.fps).toBe(30);
		expect(asset.hasAudio).toBe(true);
		expect(asset.thumbnailUrl).toBe(
			"capacitor://localhost/_capacitor_file_/sandbox/Thumbnails/native-1/thumb-000.jpg",
		);
		// Never real bytes on the JS heap — see the file's own header comment.
		expect(asset.file.size).toBe(0);
		expect(asset.file.name).toBe("clip.mp4");
	});

	test("fps is undefined when the native probe reported no frame rate (e.g. an image)", () => {
		const imageHandle: NativeMediaHandle = { ...handle, kind: "image", frameRate: null, hasAudio: false };
		const imageProxy: NativeProxyProgress = { ...doneProxy, proxyWidth: undefined, proxyHeight: undefined };
		const asset = buildMediaAssetFromNativeImport({ handle: imageHandle, proxy: imageProxy, toPlaybackUri });
		expect(asset.fps).toBeUndefined();
		// Falls back to the source probe's dims when the proxy didn't resize anything.
		expect(asset.width).toBe(960);
		expect(asset.height).toBe(540);
	});

	test("throws if the proxy is not stage \"done\"", () => {
		const errorProxy: NativeProxyProgress = { assetId: "native-1", stage: "error", fraction: 1, error: "boom" };
		expect(() =>
			buildMediaAssetFromNativeImport({ handle, proxy: errorProxy, toPlaybackUri }),
		).toThrow();
	});

	test("thumbnailUrl is undefined when the proxy produced no thumbnail strip", () => {
		const noThumbs: NativeProxyProgress = { ...doneProxy, thumbnailUris: undefined };
		const asset = buildMediaAssetFromNativeImport({ handle, proxy: noThumbs, toPlaybackUri });
		expect(asset.thumbnailUrl).toBeUndefined();
	});
});

// --- importMediaFromNative: the full orchestration, against a real ---------
// --- EditorCore singleton and a fake NativeMediaSource. --------------------

function fakeSource(overrides: Partial<NativeMediaSource> = {}): NativeMediaSource {
	return {
		async pickMedia() {
			return [];
		},
		async *generateProxy() {
			// no-op default
		},
		toPlaybackUri: (uri: string) => `webview://${uri}`,
		async getMediaRoot() {
			return null;
		},
		...overrides,
	};
}

function makeHandle(id: string): NativeMediaHandle {
	return {
		id,
		uri: `/sandbox/Media/${id}.mp4`,
		kind: "video",
		fileName: `${id}.mp4`,
		sizeBytes: 1000,
		durationMicros: 2_000_000,
		width: 640,
		height: 360,
		hasAudio: true,
		codec: "avc1",
		frameRate: { numerator: 30, denominator: 1 },
	};
}

describe("importMediaFromNative", () => {
	let notifications: Notification[] = [];

	beforeEach(() => {
		EditorCore.reset();
		notifications = [];
		setNotifier((n) => notifications.push(n));
		// AddMediaAssetCommand's own failure-handling path (storage save
		// rejects -> roll back the optimistic add) reads
		// `editor.scenes.getActiveScene()`, which throws if nothing has ever
		// set an active project/scene — as nothing does by default under
		// `bun test` (there's no earlier app-boot step to have done it). Reuse
		// the EDL fixture's project+scene (already exercised elsewhere in this
		// package) purely as bootstrap data; these tests don't touch its
		// content.
		const editor = EditorCore.getInstance();
		editor.project.setActiveProject({ project: buildFixtureProject() });
		editor.scenes.initializeScenes({
			scenes: [buildFixtureScene()],
			currentSceneId: "scene-1",
		});
	});

	afterEach(() => {
		resetNotifier();
		EditorCore.reset();
	});

	test("no media picked -> empty result, no assets added, no crash", async () => {
		const editor = EditorCore.getInstance();
		const result = await importMediaFromNative({
			editor,
			projectId: "p1",
			source: fakeSource(),
			kinds: ["video"],
			allowMultiple: false,
		});
		expect(result.imported).toHaveLength(0);
		expect(result.failed).toHaveLength(0);
		expect(editor.media.getAssets()).toHaveLength(0);
	});

	test("a successful import adds exactly one MediaAsset to the editor", async () => {
		const editor = EditorCore.getInstance();
		const handle = makeHandle("a1");
		const source = fakeSource({
			async pickMedia() {
				return [handle];
			},
			async *generateProxy({ handle: h }) {
				yield { assetId: h.id, stage: "transcoding", fraction: 0.5 } satisfies NativeProxyProgress;
				yield {
					assetId: h.id,
					stage: "done",
					fraction: 1,
					proxyUri: `/sandbox/Proxies/${h.id}.mp4`,
					proxyWidth: 320,
					proxyHeight: 180,
				} satisfies NativeProxyProgress;
			},
		});

		const result = await importMediaFromNative({
			editor,
			projectId: "p1",
			source,
			kinds: ["video"],
			allowMultiple: false,
		});

		expect(result.failed).toHaveLength(0);
		expect(result.imported).toHaveLength(1);
		expect(result.imported[0]?.name).toBe("a1.mp4");
		expect(result.imported[0]?.url).toBe(`webview:///sandbox/Proxies/a1.mp4`);
		// It really landed in the engine's media list, not just the return value.
		expect(editor.media.getAssets()).toHaveLength(1);
		expect(editor.media.getAssets()[0]?.id).toBe(result.imported[0]?.id);
	});

	test("a proxy that ends in \"error\" is routed to `failed`, not thrown, and does not add an asset", async () => {
		const editor = EditorCore.getInstance();
		const handle = makeHandle("bad1");
		const source = fakeSource({
			async pickMedia() {
				return [handle];
			},
			async *generateProxy({ handle: h }) {
				yield { assetId: h.id, stage: "error", fraction: 1, error: "unsupported codec" } satisfies NativeProxyProgress;
			},
		});

		const result = await importMediaFromNative({
			editor,
			projectId: "p1",
			source,
			kinds: ["video"],
			allowMultiple: false,
		});

		expect(result.imported).toHaveLength(0);
		expect(result.failed).toHaveLength(1);
		expect(result.failed[0]?.error).toBe("unsupported codec");
		expect(editor.media.getAssets()).toHaveLength(0);
		expect(notifications.some((n) => n.level === "error")).toBe(true);
	});

	test("generateProxy throwing mid-stream is caught, routed to `failed`, and doesn't abort the rest of the batch", async () => {
		const editor = EditorCore.getInstance();
		const throwingHandle = makeHandle("throws1");
		const okHandle = makeHandle("ok1");
		const source = fakeSource({
			async pickMedia() {
				return [throwingHandle, okHandle];
			},
			async *generateProxy({ handle: h }) {
				if (h.id === "throws1") {
					throw new Error("native transcode crashed");
				}
				yield {
					assetId: h.id,
					stage: "done",
					fraction: 1,
					proxyUri: `/sandbox/Proxies/${h.id}.mp4`,
				} satisfies NativeProxyProgress;
			},
		});

		const result = await importMediaFromNative({
			editor,
			projectId: "p1",
			source,
			kinds: ["video"],
			allowMultiple: true,
		});

		expect(result.failed).toHaveLength(1);
		expect(result.failed[0]?.handle.id).toBe("throws1");
		expect(result.imported).toHaveLength(1);
		expect(result.imported[0]?.name).toBe("ok1.mp4");
	});

	// Report 7f9908ca: the app showed nothing when an import failed.
	const failedPick = (reason?: string): Partial<NativeMediaSource> => ({
		async pickMedia({ onProgress }) {
			onProgress?.({ index: 0, total: 1, stage: "error", fraction: 1, error: "PHPhotosErrorDomain 3164", reason });
			return [];
		},
	});

	test("a photo that cannot be loaded: the person gets the reason in plain words", async () => {
		const shown: string[] = [];
		const run = (source: Partial<NativeMediaSource>) =>
			importMediaFromNative({
				editor: EditorCore.getInstance(),
				projectId: "p1",
				source: fakeSource(source),
				kinds: ["video", "image"],
				allowMultiple: true,
				onFault: (text) => shown.push(text),
			});
		await run(failedPick("cloud"));
		await run(failedPick("space"));
		await run(failedPick());
		expect(shown).toEqual([
			"The photo or video was not imported. It is in iCloud, and this phone could not download it. Check your internet connection, then try again.",
			"The photo or video was not imported. This phone does not have enough free space. Make some space, then try again.",
			"The photo or video was not imported. If it is in the cloud, check your internet connection. Check also that this phone has free space. Then try again. (PHPhotosErrorDomain 3164)",
		]);
	});

	test("a film that cannot be prepared: one message for the whole batch, and the good film comes in", async () => {
		const shown: string[] = [];
		const result = await importMediaFromNative({
			editor: EditorCore.getInstance(),
			projectId: "p1",
			source: fakeSource({
				async pickMedia({ onProgress }) {
					onProgress?.({ index: 0, total: 3, stage: "error", fraction: 1, error: "x", reason: "cloud" });
					return [makeHandle("bad"), makeHandle("good")];
				},
				async *generateProxy({ handle: h }) {
					yield h.id === "bad"
						? { assetId: h.id, stage: "error", fraction: 1, error: "AVFoundationErrorDomain -11807", reason: "space" }
						: { assetId: h.id, stage: "done", fraction: 1, proxyUri: `/sandbox/Proxies/${h.id}.mp4` };
				},
			}),
			kinds: ["video"],
			allowMultiple: true,
			onFault: (text) => shown.push(text),
		});
		expect(result.imported).toHaveLength(1);
		expect(shown[0]).toStartWith("2 of 3 items were not imported. ");
	});

	test("a photo that the app cannot store: the person reads it, the clip does not only go away", async () => {
		const shown: string[] = [];
		const editor = EditorCore.getInstance();
		await importMediaFromNative({
			editor,
			projectId: "p1",
			source: fakeSource({ pickMedia: async () => [{ ...makeHandle("photo"), kind: "image" }] }),
			kinds: ["video", "image"],
			allowMultiple: true,
			onFault: (text) => shown.push(text),
		});
		await Bun.sleep(5); // `bun test` has no file store, so the save fails
		expect(editor.media.getAssets()).toHaveLength(0);
		expect(shown).toHaveLength(1);
		expect(shown[0]).toStartWith("The photo or video was not imported. ");
	});

	test("a cancel shows nothing", async () => {
		const shown: string[] = [];
		await importMediaFromNative({
			editor: EditorCore.getInstance(),
			projectId: "p1",
			source: fakeSource(),
			kinds: ["video"],
			allowMultiple: true,
			onFault: (text) => shown.push(text),
		});
		expect(shown).toEqual([]);
	});

	/** The iPhone part: a film answers with "error" only after Cancel, like the converter. */
	function slowFilms() {
		const removed: string[] = [];
		let stopFilm = () => {};
		const stopped = new Promise<void>((resolve) => { stopFilm = resolve; });
		const source = fakeSource({
			pickMedia: async () => [makeHandle("done"), makeHandle("slow"), makeHandle("next")],
			async *generateProxy({ handle: h }) {
				if (h.id === "done") {
					yield { assetId: h.id, stage: "done", fraction: 1, proxyUri: `/sandbox/Proxies/${h.id}.mp4` };
					return;
				}
				yield { assetId: h.id, stage: "transcoding", fraction: 0.3 };
				await stopped;
				yield { assetId: h.id, stage: "error", fraction: 1, error: "Swift.CancellationError 1" };
			},
			cancelImport: async () => stopFilm(),
			removeMedia: async ({ ids }) => removed.push(...ids),
		});
		return { source, removed };
	}

	test("Cancel while a film is prepared: nothing comes in, no message, and the files of the whole pick go away", async () => {
		const editor = EditorCore.getInstance();
		const { source, removed } = slowFilms();
		const shown: string[] = [];
		const labels: string[] = [];
		const result = await importMediaFromNative({
			editor,
			projectId: "p1",
			source,
			kinds: ["video"],
			allowMultiple: true,
			onFault: (text) => shown.push(text),
			onProgress: (p) => {
				labels.push(`${p.fileName} ${p.stage}`);
				if (p.stage === "transcoding") p.cancel?.();
			},
		});
		expect(result).toEqual({ imported: [], failed: [] });
		expect(editor.media.getAssets()).toHaveLength(0);
		expect(shown).toEqual([]);
		expect(removed).toEqual(["done", "slow", "next"]);
		expect(labels.at(-1)).toBe("slow.mp4 transcoding"); // the cover says nothing new after Cancel
	});

	test("Cancel while a film comes out of iCloud: the picker answers with nothing", async () => {
		let answer = (_: NativeMediaHandle[]) => {};
		const result = await importMediaFromNative({
			editor: EditorCore.getInstance(),
			projectId: "p1",
			source: fakeSource({
				pickMedia: ({ onProgress }) => {
					onProgress?.({ index: 0, total: 1, stage: "loading", fraction: 0 });
					return new Promise((resolve) => { answer = resolve; setTimeout(() => cancel?.(), 0); });
				},
				cancelImport: async () => answer([]),
			}),
			kinds: ["video"],
			allowMultiple: true,
			onProgress: (p) => { cancel = p.cancel; },
		});
		expect(result.imported).toHaveLength(0);
	});
	let cancel: (() => void) | undefined;

	test("where the phone cannot stop an import (Android), the cover gets no Cancel", async () => {
		const cancels: unknown[] = [];
		const { source } = slowFilms();
		source.cancelImport = undefined;
		source.pickMedia = async () => [makeHandle("done")];
		await importMediaFromNative({
			editor: EditorCore.getInstance(),
			projectId: "p1",
			source,
			kinds: ["video"],
			allowMultiple: true,
			onProgress: (p) => cancels.push(p.cancel),
		});
		expect(new Set(cancels)).toEqual(new Set([undefined]));
	});

	test("multiple successful imports each get distinct MediaAsset ids", async () => {
		const editor = EditorCore.getInstance();
		const h1 = makeHandle("m1");
		const h2 = makeHandle("m2");
		const source = fakeSource({
			async pickMedia() {
				return [h1, h2];
			},
			async *generateProxy({ handle: h }) {
				yield {
					assetId: h.id,
					stage: "done",
					fraction: 1,
					proxyUri: `/sandbox/Proxies/${h.id}.mp4`,
				} satisfies NativeProxyProgress;
			},
		});

		const result = await importMediaFromNative({
			editor,
			projectId: "p1",
			source,
			kinds: ["video"],
			allowMultiple: true,
		});

		expect(result.imported).toHaveLength(2);
		expect(result.imported[0]?.id).not.toBe(result.imported[1]?.id);
		expect(editor.media.getAssets()).toHaveLength(2);
	});
});
