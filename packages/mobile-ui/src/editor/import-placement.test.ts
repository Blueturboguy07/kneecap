import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { EditorCore, type TProject } from "@kneecap/editor-core";
import type { SceneTracks, TimelineElement } from "@kneecap/editor-core/timeline";
import { mediaTimeFromSeconds, ZERO_MEDIA_TIME } from "@kneecap/editor-core/wasm";
import { getNativeBridge, type NativeBridge } from "@kneecap/native-bridge";
import { storageService } from "../../../editor-core/src/services/storage/service";
import { closeMainRow, endSpeedChange, importAndPlaceMedia, insertTextElement, setMainTrackTransition, setRetime } from "./actions";

const SECOND = 120_000;
let bridge: NativeBridge;
let original: Pick<NativeBridge, "pickMedia" | "generateProxy">;

beforeEach(async () => {
	bridge = await getNativeBridge();
	original = { pickMedia: bridge.pickMedia, generateProxy: bridge.generateProxy };
	EditorCore.reset();
	const editor = EditorCore.getInstance();
	const scene: TProject["scenes"][number] = {
		id: "scene-1",
		name: "Main scene",
		isMain: true,
		tracks: { overlay: [], main: { id: "main", name: "Main", type: "video", elements: [], muted: false, hidden: false }, audio: [] },
		bookmarks: [],
		createdAt: new Date(),
		updatedAt: new Date(),
	};
	editor.project.setActiveProject({
		project: {
			metadata: { id: "p1", name: "Project 1", duration: ZERO_MEDIA_TIME, createdAt: new Date(), updatedAt: new Date() },
			scenes: [scene],
			currentSceneId: scene.id,
			settings: {
				fps: { numerator: 30, denominator: 1 },
				canvasSize: { width: 1080, height: 1920 },
				background: { type: "color", color: "#000000" },
			},
			version: 1,
		},
	});
	editor.scenes.initializeScenes({ scenes: [scene], currentSceneId: scene.id });
});

afterEach(() => {
	mock.restore();
	Object.assign(bridge, original);
	EditorCore.reset();
});

/** The person picks films of these lengths with "+". */
async function pickFilms({ lengths, lost }: { lengths: number[]; lost?: number }) {
	bridge.pickMedia = async () =>
		lengths.map((seconds) => ({
			id: `film-${seconds}`,
			uri: `/Media/film-${seconds}.mp4`,
			kind: "video" as const,
			fileName: `film-${seconds}.mp4`,
			sizeBytes: 1000,
			durationMicros: seconds * 1_000_000,
			width: 1080,
			height: 1920,
			rotationDegrees: 0 as const,
			hasAudio: true,
			codec: "avc1",
			frameRate: { numerator: 30, denominator: 1 },
		}));
	bridge.generateProxy = async function* ({ handle }) {
		yield {
			assetId: handle.id,
			stage: "done" as const,
			fraction: 1,
			proxyUri: `/Proxies/${handle.id}.mp4`,
			proxyWidth: 540,
			proxyHeight: 960,
		};
	};

	const editor = EditorCore.getInstance();
	// A test has no storage: the failed save of each film would take its clip off the timeline again.
	spyOn(storageService, "saveMediaAsset").mockImplementation(async ({ mediaAsset }) => {
		if (mediaAsset.duration === lost) throw new Error("the phone is full");
	});
	spyOn(storageService, "deleteMediaAsset").mockResolvedValue();
	spyOn(console, "error").mockImplementation(() => {});
	expect(await importAndPlaceMedia({ editor, onFault: () => {} })).toBe(lengths.length);
	return mainRow();
}

/** The main row as [start, length] in seconds. A photo or film on top of it is a fault (but the track of putBeside is not). */
function mainRow() {
	const { main, overlay } = EditorCore.getInstance().scenes.getActiveScene().tracks;
	expect(overlay.filter((track) => track.type === "video" && track.id !== "video")).toHaveLength(0);
	return main.elements.map((e) => [Number(e.startTime) / SECOND, Number(e.duration) / SECOND]);
}

function putLineAt(seconds: number) {
	spyOn(EditorCore.getInstance().playback, "getCurrentTime").mockReturnValue(mediaTimeFromSeconds({ seconds }));
}

// Report d393fb94 ("drops fps"): films picked together all started at the playhead. Only the first
// one got a place on the main track. Each other film became a full-size layer on top, so the phone
// decoded and drew all of them for each frame.
test("films picked together go one after the other on the main track", async () => {
	expect(await pickFilms({ lengths: [2, 3, 4] })).toEqual([
		[0, 2],
		[2, 3],
		[5, 4],
	]);
});

// The first clip of an empty main track goes to 0:00, also when the playhead is later.
test("films picked together leave no black gap when the playhead is not at 0:00", async () => {
	putLineAt(3);
	expect(await pickFilms({ lengths: [2, 3, 4] })).toEqual([
		[0, 2],
		[2, 3],
		[5, 4],
	]);
});

// Up to 1.0.19 a clip of "+" became a layer on top when the play line was not at the end. Now it goes into the main row,
// at the cut that is nearest to the line, and the clips after it move to the right.
test.each<[string, number, number[]]>([
	["at the start", 0, [6, 7, 2, 3, 4]],
	["in the first half of the second clip", 3.4, [2, 6, 7, 3, 4]],
	["in the second half of the second clip", 3.6, [2, 3, 6, 7, 4]],
	["on a cut", 5, [2, 3, 6, 7, 4]],
	["at the end", 9, [2, 3, 4, 6, 7]],
])("films of + go to the nearest cut of the main row: the line is %s", async (_, line, lengths) => {
	await pickFilms({ lengths: [2, 3, 4] });
	putLineAt(line);
	let start = 0;
	expect(await pickFilms({ lengths: [6, 7] })).toEqual(lengths.map((length) => [(start += length) - length, length]));
});

test("transitions make the project shorter: at its end the film still goes to the end of the row", async () => {
	const editor = EditorCore.getInstance();
	await pickFilms({ lengths: [2, 2, 2, 2] });
	const [{ id: afterElementId }] = editor.scenes.getActiveScene().tracks.main.elements;
	setMainTrackTransition({ editor, afterElementId, kind: "fade", durationSec: 1, applyToAll: true });
	const end = Number(editor.timeline.getTotalDuration()) / SECOND;
	expect(end).toBeLessThan(6);
	putLineAt(end);
	expect((await pickFilms({ lengths: [5] })).at(-1)).toEqual([8, 5]);
});

/** Puts other tracks beside the main row: each element is [name, start, length] in seconds. */
function putBeside({ tracks }: { tracks: Partial<Record<"text" | "caption" | "video" | "audio", [string, number, number][]>> }) {
	const editor = EditorCore.getInstance();
	const elements = (list: [string, number, number][] = []) =>
		list.map(([name, start, length]) => ({
			id: name,
			name,
			startTime: mediaTimeFromSeconds({ seconds: start }),
			duration: mediaTimeFromSeconds({ seconds: length }),
			trimStart: ZERO_MEDIA_TIME,
			trimEnd: ZERO_MEDIA_TIME,
			params: { content: name },
		}));
	const { main } = editor.scenes.getActiveScene().tracks;
	editor.timeline.updateTracks({
		main,
		overlay: [
			{ id: "text", name: "", type: "text", hidden: false, elements: elements(tracks.text).map((e) => ({ ...e, type: "text" })) },
			{ id: "caption", name: "", type: "caption", hidden: true, elements: elements(tracks.caption).map((e) => ({ ...e, type: "caption", words: [] })) },
			{ id: "video", name: "", type: "video", hidden: false, muted: false, elements: elements(tracks.video).map((e) => ({ ...e, type: "video", mediaId: "layer" })) },
		],
		audio: [
			{ id: "audio", name: "", type: "audio", muted: false, elements: elements(tracks.audio).map((e) => ({ ...e, type: "audio", sourceType: "upload", mediaId: "sound" })) },
		],
	});
}

/** The starts in seconds of what is beside the main row. */
function beside(tracks: SceneTracks | null = EditorCore.getInstance().scenes.getActiveScene().tracks) {
	const elements = [...(tracks?.overlay ?? []), ...(tracks?.audio ?? [])].flatMap((track): TimelineElement[] => track.elements);
	return Object.fromEntries(elements.map((e) => [e.name, Math.round((Number(e.startTime) / SECOND) * 1000) / 1000]));
}

// Up to 1.0.20 only the clips moved: the captions of the later clips lay on the new clip.
test("what starts on the later clips moves with them; what starts before the cut stays; one Undo and one Redo", async () => {
	const editor = EditorCore.getInstance();
	await pickFilms({ lengths: [2, 3, 4] });
	putBeside({
		tracks: {
			text: [["one frame before the cut", 5 - 1 / 30, 1 / 30], ["at the cut", 5, 1], ["after the film", 12, 1]],
			caption: [["early words", 1, 1], ["late words", 5.5, 1]],
			video: [["layer over the cut", 4, 3], ["layer", 7.5, 1]],
			audio: [["song", 0, 9], ["late sound", 6.25, 1]],
		},
	});
	const before = editor.scenes.getActiveScene().tracks;
	putLineAt(5);
	expect((await pickFilms({ lengths: [6, 7] })).map(([start]) => start)).toEqual([0, 2, 5, 11, 18]);
	const after = {
		"one frame before the cut": 4.967,
		"at the cut": 18,
		"after the film": 25,
		"early words": 1,
		"late words": 18.5,
		"layer over the cut": 4,
		layer: 20.5,
		song: 0,
		"late sound": 19.25,
	};
	expect(beside()).toEqual(after);
	editor.command.undo();
	expect(editor.scenes.getActiveScene().tracks).toEqual(before);
	expect(editor.media.getAssets()).toHaveLength(3);
	editor.command.redo();
	expect(beside()).toEqual(after);
	expect(editor.media.getAssets()).toHaveLength(5);
	editor.command.undo();
	expect(editor.scenes.getActiveScene().tracks).toEqual(before);
});

test("a text on the film stays on it when no clip comes later", async () => {
	insertTextElement({ editor: EditorCore.getInstance(), content: "Start with text" });
	await pickFilms({ lengths: [2] });
	putLineAt(5);
	expect(await pickFilms({ lengths: [3] })).toEqual([[0, 2], [2, 3]]);
	expect(beside()).toEqual({ Text: 0 });
});

// A drag puts a text on the frame that is nearest to the cut, and a film of a phone does not end on a frame.
test("a text that a drag put on the cut belongs to the later clip", async () => {
	await pickFilms({ lengths: [2.345, 3] });
	putBeside({ tracks: { text: [["title", 70 / 30, 1]] } });
	putLineAt(2.345);
	await pickFilms({ lengths: [4.12, 5.21] });
	expect(beside()).toEqual({ title: 11.663 });
});

test("with transitions a text stays on the same picture of its clip", async () => {
	const editor = EditorCore.getInstance();
	await pickFilms({ lengths: [4, 5, 6, 7] });
	const [{ id: afterElementId }] = editor.scenes.getActiveScene().tracks.main.elements;
	setMainTrackTransition({ editor, afterElementId, kind: "fade", durationSec: 1, applyToAll: true });
	putBeside({ tracks: { text: [["on the second clip", 5, 1], ["on the last clip", 21, 1]] } });
	/** How long after the start of its clip the text shows, in the film that the person sees. */
	const onClip = () => {
		const shown = editor.timeline.getRenderTracks();
		const start = (seconds: number) => Number(shown?.main.elements.find((clip) => clip.duration === seconds * SECOND)?.startTime) / SECOND;
		const text = beside(shown);
		return [text["on the second clip"] - start(5), text["on the last clip"] - start(7)];
	};
	expect(onClip()).toEqual([1, 6]);
	putLineAt(4);
	await pickFilms({ lengths: [8] });
	expect(beside()).toEqual({ "on the second clip": 13, "on the last clip": 29 });
	expect(onClip()).toEqual([1, 6]);
	// The film is shorter than the row, so this line is in the last clip of the row: the new clip goes to the end.
	putLineAt(Number(editor.timeline.getTotalDuration()) / SECOND);
	expect((await pickFilms({ lengths: [9] })).at(-1)).toEqual([30, 9]);
	expect(beside()).toEqual({ "on the second clip": 13, "on the last clip": 29 });
	expect(onClip()).toEqual([1, 6]);
});

// Up to 1.0.21 "Speed" left a hole in the row. A project can still have one, and "+" closes it.
test("a text stays on its clip when the row had a hole", async () => {
	const editor = EditorCore.getInstance();
	await pickFilms({ lengths: [4, 5] });
	const { id, elements } = editor.scenes.getActiveScene().tracks.main;
	editor.timeline.updateElementRetime({ trackId: id, elementId: elements[0].id, retime: { rate: 2, maintainPitch: false } });
	expect(mainRow()).toEqual([[0, 2], [4, 5]]);
	putBeside({ tracks: { text: [["title", 5, 1]] } });
	putLineAt(2);
	expect(await pickFilms({ lengths: [3] })).toEqual([[0, 2], [2, 3], [5, 5]]);
	expect(beside()).toEqual({ title: 6 });
});

// When two sounds lie over each other in one track, the exported film plays the rest of the first one too late.
test("when a hole in the row closes, no text or sound slides over the one before it", async () => {
	const editor = EditorCore.getInstance();
	await pickFilms({ lengths: [4, 5] });
	const { id, elements } = editor.scenes.getActiveScene().tracks.main;
	editor.timeline.updateElementRetime({ trackId: id, elementId: elements[0].id, retime: { rate: 2, maintainPitch: false } });
	putBeside({ tracks: { text: [["title", 4.5, 1]], audio: [["voice 1", 0, 3], ["voice 2", 4, 2], ["voice 3", 7, 1]] } });
	putLineAt(9);
	expect(await pickFilms({ lengths: [3] })).toEqual([[0, 2], [2, 5], [7, 3]]);
	expect(beside()).toEqual({ title: 2.5, "voice 1": 0, "voice 2": 3, "voice 3": 5 });
});

test("a film that the phone could not store leaves no black hole in the row", async () => {
	await pickFilms({ lengths: [2, 3] });
	putBeside({ tracks: { text: [["title", 2.5, 1]] } });
	putLineAt(2);
	await pickFilms({ lengths: [6, 7], lost: 6 });
	await new Promise((resolve) => setTimeout(resolve, 1));
	expect(mainRow()).toEqual([[0, 2], [2, 7], [9, 3]]);
	expect(beside()).toEqual({ title: 9.5 });
});

/** The person moves the Speed slider of a clip of the row, step by step, and lets it go. */
function speed({ clip, rates }: { clip: number; rates: number[] }) {
	const editor = EditorCore.getInstance();
	const { id, elements } = editor.scenes.getActiveScene().tracks.main;
	for (const rate of rates) setRetime({ editor, ref: { trackId: id, elementId: elements[clip].id }, rate, maintainPitch: true });
	endSpeedChange();
}

// Up to 1.0.21 a faster clip left a hole in the row, and a slower one lay over the next clip.
test.each<[string, number, number[], number[][], Record<string, number>]>([
	["faster", 2, [1.4, 2], [[0, 2], [2, 2], [4, 5]], { title: 1, "on it": 2.5, next: 4, song: 0, sound: 5, layer: 6, late: 9 }],
	["slower", 0.5, [0.7, 0.5], [[0, 2], [2, 8], [10, 5]], { title: 1, "on it": 4, next: 10, song: 0, sound: 11, layer: 12, late: 15 }],
])("Speed: %s", async (_, rate, rates, row, starts) => {
	const editor = EditorCore.getInstance();
	await pickFilms({ lengths: [2, 4, 5] });
	putBeside({
		tracks: {
			text: [["title", 1, 1], ["on it", 3, 3], ["next", 6, 1]],
			video: [["layer", 8, 1]],
			audio: [["song", 0, 5], ["sound", 7, 1], ["late", 11, 1]],
		},
	});
	const before = editor.scenes.getActiveScene().tracks;
	speed({ clip: 1, rates });
	expect(mainRow()).toEqual(row);
	expect(beside()).toEqual(starts);
	const { overlay } = editor.scenes.getActiveScene().tracks;
	// The text shows as long as its part of the clip, so the text of the next clip can start with that clip.
	expect(overlay[0].elements.map((e) => Number(e.duration) / SECOND)).toEqual([1, 3 / rate, 1]);
	const after = editor.scenes.getActiveScene().tracks;
	editor.command.undo();
	expect(editor.scenes.getActiveScene().tracks).toEqual(before);
	editor.command.redo();
	expect(editor.scenes.getActiveScene().tracks).toEqual(after);
	speed({ clip: 1, rates: [1] });
	expect(mainRow()).toEqual([[0, 2], [2, 4], [6, 5]]);
	expect(beside()).toEqual(beside(before));
});

test("the captions of a faster clip stay with its words, and the captions after it follow", async () => {
	const editor = EditorCore.getInstance();
	await pickFilms({ lengths: [4, 5] });
	putBeside({ tracks: { caption: [["one", 0, 2], ["two", 2, 2], ["three", 4, 3]] } });
	const tracks = editor.scenes.getActiveScene().tracks;
	const word = (text: string, from: number, to: number) => ({ text, startTime: mediaTimeFromSeconds({ seconds: from }), endTime: mediaTimeFromSeconds({ seconds: to }) });
	const overlay = tracks.overlay.map((track) =>
		track.type === "caption" ? { ...track, elements: track.elements.map((e) => ({ ...e, words: [word("a", 0, 1), word("b", 1, 2)] })) } : track,
	);
	editor.timeline.updateTracks({ ...tracks, overlay });
	speed({ clip: 0, rates: [2] });
	const captions = editor.scenes.getActiveScene().tracks.overlay.flatMap((track) => (track.type === "caption" ? track.elements : []));
	expect(captions.map((e) => [Number(e.startTime) / SECOND, Number(e.duration) / SECOND, Number(e.words[1].endTime) / SECOND])).toEqual([
		[0, 1, 1],
		[1, 1, 1],
		[2, 3, 2],
	]);
});

// The caption over the cut kept its length, so it pushed each caption after it: they all came too late.
test("Speed: a caption over the cut ends on the same picture, and the captions after it come with theirs", async () => {
	const editor = EditorCore.getInstance();
	await pickFilms({ lengths: [4, 4, 5] });
	putBeside({ tracks: { caption: [0, 1.5, 3, 4.5, 6, 7.5, 9, 10.5].map((start) => [`from ${start}`, start, 1.5]) } });
	const times = () => editor.scenes.getActiveScene().tracks.overlay[0].elements.map((e) => [Number(e.startTime) / SECOND, Number(e.duration) / SECOND]);
	speed({ clip: 1, rates: [2] });
	expect(mainRow()).toEqual([[0, 4], [4, 2], [6, 5]]);
	expect(times()).toEqual([[0, 1.5], [1.5, 1.5], [3, 1.25], [4.25, 0.75], [5, 0.75], [5.75, 1.25], [7, 1.5], [8.5, 1.5]]);
	editor.command.undo();
	speed({ clip: 1, rates: [0.5] });
	expect(mainRow()).toEqual([[0, 4], [4, 8], [12, 5]]);
	expect(times()).toEqual([[0, 1.5], [1.5, 1.5], [3, 2], [5, 3], [8, 3], [11, 2], [13, 1.5], [14.5, 1.5]]);
});

test("Speed back to normal in a project of 1.0.21 with a hole: each text is on its clip again", async () => {
	const editor = EditorCore.getInstance();
	await pickFilms({ lengths: [4, 5] });
	putBeside({ tracks: { text: [["one", 0, 4], ["two", 4, 5]] } });
	const { id, elements } = editor.scenes.getActiveScene().tracks.main;
	editor.timeline.updateElementRetime({ trackId: id, elementId: elements[0].id, retime: { rate: 2, maintainPitch: false } });
	expect(mainRow()).toEqual([[0, 2], [4, 5]]);
	speed({ clip: 0, rates: [1] });
	expect(mainRow()).toEqual([[0, 4], [4, 5]]);
	expect(beside()).toEqual({ one: 0, two: 4 });
});

// The film has the clips one after the other. Up to 1.0.22 the preview of such a project was black in the hole, and the texts of its film came late.
test.each<[string, number, number[][], Record<string, number>]>([
	["a hole of 1.0.21", 2, [[0, 2], [2, 5], [7, 2]], { on: 1, next: 2, song: 0, sound: 3, layer: 7.5, after: 9 }],
	["a clip under another one", 0.5, [[0, 8], [8, 5], [13, 2]], { on: 1, next: 8, song: 0, sound: 9, layer: 13.5, after: 15 }],
])("an old project opens with its row closed: %s", async (_, rate, row, starts) => {
	const editor = EditorCore.getInstance();
	await pickFilms({ lengths: [4, 5, 2] });
	putBeside({ tracks: { text: [["on", 1, 1], ["next", 4, 1], ["after", 11, 1]], audio: [["song", 0, 2], ["sound", 5, 1]], video: [["layer", 9.5, 1]] } });
	const { id, elements } = editor.scenes.getActiveScene().tracks.main;
	editor.timeline.updateElementRetime({ trackId: id, elementId: elements[0].id, retime: { rate, maintainPitch: false } });
	const old = editor.scenes.getActiveScene().tracks;
	closeMainRow({ editor });
	expect(mainRow()).toEqual(row);
	expect(beside()).toEqual(starts);
	const closed = editor.scenes.getActiveScene().tracks;
	editor.command.undo();
	expect(editor.scenes.getActiveScene().tracks).toEqual(old);
	editor.command.redo();
	closeMainRow({ editor });
	expect(editor.scenes.getActiveScene().tracks).toEqual(closed);
});
