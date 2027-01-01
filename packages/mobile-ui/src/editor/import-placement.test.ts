import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { partOf } from "../../../editor-core/src/test-support/part-of";
import { EditorCore, type TProject } from "@kneecap/editor-core";
import type { SceneTracks, TimelineElement } from "@kneecap/editor-core/timeline";
import { mediaTimeFromSeconds, ZERO_MEDIA_TIME } from "@kneecap/editor-core/wasm";
import { getNativeBridge, type NativeBridge } from "@kneecap/native-bridge";
import { storageService } from "../../../editor-core/src/services/storage/service";
import {
	closeMainRow,
	commitElementTrim,
	commitMainTrackReorder,
	deleteSelected,
	endSpeedChange,
	importAndPlaceAudio,
	importAndPlaceMedia,
	importAndPlaceOverlay,
	insertTextElement,
	scrubElementTrim,
	setMainTrackTransition,
	setRetime,
	splitAtPlayhead,
} from "./actions";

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

// Up to 1.0.25 each file of a pick for Overlay or Audio had its own Undo, and one more took them out of the project.
test.each([
	["overlays", importAndPlaceOverlay, ["video", "video", "video"], 0],
	["sounds", importAndPlaceAudio, ["audio", "audio", "audio"], 1],
] as const)("%s picked together are one Undo", async (_, importAndPlace, types, sounds) => {
	const editor = EditorCore.getInstance();
	await pickFilms({ lengths: [9] });
	const before = editor.scenes.getActiveScene().tracks;
	const { pickMedia } = bridge;
	await pickFilms({ lengths: [2, 3, 4] });
	editor.command.undo();
	const films = await bridge.pickMedia({ kinds: ["video"], allowMultiple: true });
	bridge.pickMedia = async () => films.map((film) => ({ ...film, kind: sounds ? ("audio" as const) : ("video" as const) }));
	expect(await importAndPlace({ editor, onFault: () => {} })).toBe(3);
	const { main, overlay, audio } = editor.scenes.getActiveScene().tracks;
	expect(main).toEqual(before.main);
	expect([...overlay, ...audio].map((track) => track.type)).toEqual([...types]);
	expect([...overlay, ...audio].map((track) => track.elements.map((e) => e.duration / SECOND)).sort()).toEqual([[2], [3], [4]]);
	editor.command.undo();
	expect(editor.scenes.getActiveScene().tracks).toEqual(before);
	expect(editor.media.getAssets()).toHaveLength(1);
	editor.command.redo();
	expect(editor.media.getAssets()).toHaveLength(4);
	expect(editor.scenes.getActiveScene().tracks.audio).toHaveLength(audio.length);
	bridge.pickMedia = pickMedia;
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

/** What is beside the main row as [start, length] in seconds. */
function places(tracks: SceneTracks | null = EditorCore.getInstance().scenes.getActiveScene().tracks) {
	const elements = [...(tracks?.overlay ?? []), ...(tracks?.audio ?? [])].flatMap((track): TimelineElement[] => track.elements);
	const seconds = (ticks: number) => Math.round((ticks / SECOND) * 1000) / 1000;
	return Object.fromEntries(elements.map((e) => [e.name, [seconds(e.startTime), seconds(e.duration)]]));
}

/** Does the edit, looks at the result, and proves that one Undo gives the old project back and Redo the new one. */
function expectEdit({ edit, row, after }: { edit: () => void; row: number[][]; after: Record<string, number[]> }) {
	const editor = EditorCore.getInstance();
	const before = editor.scenes.getActiveScene().tracks;
	edit();
	expect(mainRow()).toEqual(row);
	expect(places()).toEqual(after);
	editor.command.undo();
	expect(editor.scenes.getActiveScene().tracks).toEqual(before);
	editor.command.redo();
	expect(places()).toEqual(after);
}

const clipRef = (clip: number) => {
	const { id, elements } = EditorCore.getInstance().scenes.getActiveScene().tracks.main;
	return { trackId: id, elementId: elements[clip].id };
};
const deleteClip = (clip: number) => deleteSelected({ editor: EditorCore.getInstance(), refs: [clipRef(clip)] });
const trim = (clip: number, edge: "start" | "end", boundarySec: number) =>
	commitElementTrim({ editor: EditorCore.getInstance(), ...clipRef(clip), edge, boundarySec });
const order = (clips: number[]) =>
	commitMainTrackReorder({ editor: EditorCore.getInstance(), trackId: clipRef(0).trackId, orderedElementIds: clips.map((clip) => clipRef(clip).elementId) });

// Up to 1.0.23 Delete, trim and drag moved only the clips. The texts, captions, sounds and layers of the later clips kept
// their time, so they lay on other pictures, and the film went on in black below the title and the song.
test("Delete: the later texts, captions, sounds and layers go with their clips; what lies on the clip goes with it", async () => {
	await pickFilms({ lengths: [2, 4, 5] });
	putBeside({
		tracks: {
			text: [["first", 1, 0.5], ["over the cut", 1.5, 1], ["on it", 3, 1], ["over its end", 5, 2], ["next", 7, 1], ["end card", 11, 2]],
			caption: [["a", 0, 2], ["b", 2, 2], ["c", 4, 2], ["d", 6, 2]],
			video: [["layer on it", 2.5, 1], ["layer", 8, 1]],
			audio: [["sound on it", 2, 3], ["sound over its end", 5, 2], ["late sound", 9, 2]],
		},
	});
	expectEdit({
		edit: () => deleteClip(1),
		row: [[0, 2], [2, 5]],
		after: {
			first: [1, 0.5],
			"over the cut": [1.5, 0.5],
			"over its end": [2, 1],
			next: [3, 1],
			"end card": [7, 2],
			a: [0, 2],
			d: [2, 2],
			layer: [4, 1],
			"sound over its end": [2, 1],
			"late sound": [5, 2],
		},
	});
	// The sound goes on at the same place of its file, so it stays in time with the picture.
	expect(beginnings()).toEqual({ "sound over its end": 1 });
});

const wholeVideo = { text: [["title", 0, 11]], audio: [["song", 0, 11]] } satisfies Parameters<typeof putBeside>[0]["tracks"];
test.each<[string, () => void, number]>([
	["the first clip is deleted", () => deleteClip(0), 9],
	["the last clip is deleted", () => deleteClip(2), 6],
	["a clip gets shorter at its end", () => trim(1, "end", 3), 8],
	["a clip gets shorter at its start", () => trim(0, "start", 1), 10],
	["the last clip gets shorter and longer again", () => [trim(2, "end", 7), trim(2, "end", 10)], 10],
	["the clips get a new order", () => order([2, 0, 1]), 11],
	["a clip gets faster", () => speed({ clip: 1, rates: [2] }), 9],
])("a title and a song over the whole video stay over the whole video: %s", async (_, edit, end) => {
	await pickFilms({ lengths: [2, 4, 5] });
	putBeside({ tracks: wholeVideo });
	edit();
	expect(places()).toEqual({ title: [0, end], song: [0, end] });
});

test("the only clip is deleted: what lies on it goes, the title and the song over the whole video wait for the next clip", async () => {
	await pickFilms({ lengths: [4] });
	putBeside({ tracks: { text: [["title", 0, 4]], caption: [["words", 1, 1]], audio: [["song", 0, 4]] } });
	expectEdit({ edit: () => deleteClip(0), row: [], after: { title: [0, 4], song: [0, 4] } });
});

test("trim at the end: each thing keeps its distance to the start of its clip, and nothing goes over the end of the film", async () => {
	await pickFilms({ lengths: [6, 5] });
	putBeside({
		tracks: {
			text: [["stays", 0.5, 0.5], ["cut", 2.5, 1], ["moves 1", 4, 0.5], ["moves 2", 5, 1], ["next", 6, 1]],
			caption: [["said", 0, 2], ["half said", 2, 2], ["not said", 4, 2], ["next words", 6, 2]],
			audio: [["voice", 2.5, 1], ["sound", 5, 0.5], ["song", 5.5, 5.5]],
		},
	});
	expectEdit({
		edit: () => trim(0, "end", 3),
		row: [[0, 3], [3, 5]],
		after: {
			stays: [0.5, 0.5],
			cut: [1, 0.5],
			"moves 1": [1.5, 0.5],
			"moves 2": [2, 1],
			next: [3, 1],
			said: [0, 2],
			"half said": [2, 1],
			"next words": [3, 2],
			voice: [1.5, 1],
			sound: [2.5, 0.5],
			song: [3, 5],
		},
	});
});

// Up to 1.0.24 only the captions stayed on their words: a text, sound or layer kept its time after the start of the clip.
const onFirst = {
	text: [["gone", 0.5, 1], ["starts before", 1.5, 1.5], ["after", 4, 1], ["over the end", 5, 2], ["next", 7.5, 1]],
	caption: [["no words", 0, 1], ["half", 1, 2], ["word", 3, 2], ["next words", 6, 2]],
	video: [["layer", 1, 2], ["layer 2", 3.5, 1]],
	audio: [["beep", 0, 1], ["sound", 1, 3], ["sound 2", 4.5, 1], ["next sound", 6, 2]],
} satisfies Parameters<typeof putBeside>[0]["tracks"];
const onSamePicture = {
	"starts before": [0, 1],
	after: [2, 1],
	"over the end": [3, 2],
	next: [5.5, 1],
	half: [0, 1],
	word: [1, 2],
	"next words": [4, 2],
	layer: [0, 1],
	"layer 2": [1.5, 1],
	sound: [0, 2],
	"sound 2": [2.5, 1],
	"next sound": [4, 2],
};
/** Where the files of the sounds and layers, and the captions, begin: in seconds. */
const beginnings = () => {
	const { overlay, audio } = EditorCore.getInstance().scenes.getActiveScene().tracks;
	return Object.fromEntries([...overlay, ...audio].flatMap((track): TimelineElement[] => track.elements).flatMap((e) => (e.trimStart ? [[e.name, e.trimStart / SECOND]] : [])));
};

test("trim at the start: each thing stays on the same picture, a cut sound goes on in its file; there and back changes nothing", async () => {
	const editor = EditorCore.getInstance();
	await pickFilms({ lengths: [6, 5] });
	putBeside({ tracks: onFirst });
	const before = editor.scenes.getActiveScene().tracks;
	// The preview shows the same while the finger is on the handle, and also when the finger goes back.
	const shown = () => places(editor.timeline.getPreviewTracks());
	scrubElementTrim({ editor, ...clipRef(0), edge: "start", boundarySec: 2 });
	expect(shown()).toMatchObject(onSamePicture);
	scrubElementTrim({ editor, ...clipRef(0), edge: "start", boundarySec: 0 });
	trim(0, "start", 0);
	expect(editor.scenes.getActiveScene().tracks).toBe(before);
	expectEdit({ edit: () => trim(0, "start", 2), row: [[0, 4], [4, 5]], after: onSamePicture });
	expect(beginnings()).toEqual({ half: 1, layer: 1, sound: 1 });
});

// Up to 1.0.25 only Undo brought back what the first drag cut away.
test.each(["start", "end"] as const)("a second drag of the same edge brings back what the first one cut away: %s", async (edge) => {
	const editor = EditorCore.getInstance();
	await pickFilms({ lengths: [6, 5] });
	putBeside({ tracks: onFirst });
	const scene = () => editor.scenes.getActiveScene().tracks;
	const before = scene();
	const pull = (seconds: number) => trim(0, edge, edge === "start" ? 6 - seconds : seconds);
	const to = (seconds: number) => trim(0, edge, edge === "start" ? scene().main.elements[0].duration / SECOND - seconds : seconds);
	pull(4);
	const one = scene();
	// Two drags give the same as one, and the preview shows it while the finger is down.
	to(1);
	expect(scene()).not.toEqual(one);
	scrubElementTrim({ editor, ...clipRef(0), edge, boundarySec: edge === "start" ? -3 : 4 });
	expect(editor.timeline.getPreviewTracks()).toEqual(one);
	to(4);
	expect(scene()).toEqual(one);
	to(6);
	expect(scene()).toEqual(before);
	// Each drag has its own Undo, and the next drag after an Undo still knows what was there.
	editor.command.undo();
	expect(scene()).toEqual(one);
	editor.command.undo();
	to(6);
	expect(scene()).toEqual(before);
	// After another edit a trim starts from what is there now: the deleted text does not come back.
	to(4);
	const text = scene().overlay.flatMap((track) => (track.type === "text" ? track.elements.map((element) => ({ trackId: track.id, elementId: element.id })) : []));
	deleteSelected({ editor, refs: text });
	to(6);
	expect(scene().overlay.flatMap((track) => (track.type === "text" ? track.elements : []))).toEqual([]);
});

test.each([
	["over more clips", [4, 4, 4], 9, { song: [0, 9], next: [8, 1] }],
	["on the only clip", [12], 9, { song: [0, 9], next: [8, 1] }],
	["up to the end of the film", [4, 8], 11.5, { song: [0, 10], next: [8, 1] }],
	["the sound of the clip", [4, 4, 4], 4, { song: [0, 2], next: [8, 1] }],
	["only on the part that goes away", [4, 4, 4], 1.5, { next: [8, 1] }],
])("trim at the start of the first clip: a song from 0:00 keeps its beginning: %s", async (_, lengths, length, after) => {
	await pickFilms({ lengths });
	putBeside({ tracks: { text: [["next", 10, 1]], audio: [["song", 0, length]] } });
	trim(0, "start", 2);
	expect(places()).toEqual(partOf(after));
	expect(beginnings()).toEqual(length === 4 ? { song: 2 } : {});
	// The beginning comes back: the song still starts with the film.
	trim(0, "start", -2);
	if (length > 4) expect(places().song?.[0]).toBe(0);
});

test("trim at the start gives the same as split and delete of the first part", async () => {
	const editor = EditorCore.getInstance();
	await pickFilms({ lengths: [6, 5] });
	putBeside({ tracks: onFirst });
	putLineAt(2);
	splitAtPlayhead({ editor, ref: clipRef(0) });
	deleteClip(0);
	const split = places();
	editor.command.undo();
	editor.command.undo();
	trim(0, "start", 2);
	expect(places()).toEqual(split);
	expect(split).toEqual(onSamePicture);
	expect(beginnings()).toEqual({ half: 1, layer: 1, sound: 1 });
});

test("split of a clip with a fade to the next clip: the fade stays between the two clips, with one Undo and one Redo", async () => {
	const editor = EditorCore.getInstance();
	await pickFilms({ lengths: [4, 5] });
	setMainTrackTransition({ editor, afterElementId: clipRef(0).elementId, kind: "fade", durationSec: 1, applyToAll: false });
	const fades = () =>
		editor.scenes.getActiveTransitions().map(({ afterElementId }) =>
			editor.scenes.getActiveScene().tracks.main.elements.findIndex(({ id }) => id === afterElementId),
		);
	putLineAt(2);
	splitAtPlayhead({ editor, ref: clipRef(0) });
	expect(fades()).toEqual([1]);
	editor.command.undo();
	expect(fades()).toEqual([0]);
	editor.command.redo();
	expect(fades()).toEqual([1]);
	// A new fade at the split is a second one, and a split of the last clip moves none.
	setMainTrackTransition({ editor, afterElementId: clipRef(0).elementId, kind: "fade", durationSec: 1, applyToAll: false });
	putLineAt(7);
	splitAtPlayhead({ editor, ref: clipRef(2) });
	expect(fades().sort()).toEqual([0, 1]);
	expect(new Set(editor.scenes.getActiveTransitions().map(({ id }) => id)).size).toBe(2);
});

test("split, then a trim: two Undo and two Redo give the same clips and the same fade", async () => {
	const editor = EditorCore.getInstance();
	await pickFilms({ lengths: [4, 5] });
	setMainTrackTransition({ editor, afterElementId: clipRef(0).elementId, kind: "fade", durationSec: 1, applyToAll: false });
	putLineAt(2);
	splitAtPlayhead({ editor, ref: clipRef(0) });
	trim(2, "end", 7);
	const state = () => JSON.stringify([editor.scenes.getActiveScene().tracks.main.elements.map(({ id }) => id), editor.scenes.getActiveTransitions()]);
	const after = state();
	editor.command.undo();
	editor.command.undo();
	editor.command.redo();
	editor.command.redo();
	expect(state()).toBe(after);
});

test("trim at the start of a 2x clip with fades: things stay on the same picture, a title over the clip and long music stay", async () => {
	const editor = EditorCore.getInstance();
	await pickFilms({ lengths: [4, 8, 5] });
	speed({ clip: 1, rates: [2] });
	setMainTrackTransition({ editor, afterElementId: clipRef(0).elementId, kind: "fade", durationSec: 1, applyToAll: true });
	putBeside({
		tracks: {
			text: [["over the cut", 3, 2.5], ["on it", 6, 1], ["last", 9, 1]],
			caption: [["title", 4, 4]],
			audio: [["music", 0, 20]],
		},
	});
	expectEdit({ edit: () => trim(1, "start", 5), row: [[0, 4], [4, 3], [7, 5]], after: { "over the cut": [3, 1.5], "on it": [5, 1], last: [8, 1], title: [4, 3], music: [0, 20] } });
	trim(1, "start", 3);
	expect(places()).toMatchObject({ "over the cut": [3, 2.5], "on it": [6, 1], last: [9, 1], music: [0, 20] });
	// What covers the clip also covers what comes back.
	putBeside({ tracks: { text: [["cover", 4, 4]] } });
	trim(1, "start", 5);
	trim(1, "start", 3);
	expect(places()).toEqual({ cover: [4, 4] });
});

test("trim at the start: each word of a caption over the cut stays with its clip", async () => {
	const editor = EditorCore.getInstance();
	await pickFilms({ lengths: [4, 6] });
	putBeside({ tracks: { caption: [["talk", 3, 4]] } });
	const ticks = (seconds: number) => mediaTimeFromSeconds({ seconds });
	const words = [["before", 0, 1], ["cut", 1, 2], ["half", 2.5, 3.5], ["after", 3.5, 4]].map(([text, from, to]) => ({ text: String(text), startTime: ticks(Number(from)), endTime: ticks(Number(to)) }));
	const { tracks } = editor.scenes.getActiveScene();
	editor.timeline.updateTracks({ ...tracks, overlay: tracks.overlay.map((track) => (track.type === "caption" ? { ...track, elements: track.elements.map((e) => ({ ...e, words })) } : track)) });
	expectEdit({ edit: () => trim(1, "start", 6), row: [[0, 4], [4, 4]], after: { talk: [3, 2] } });
	const spoken = editor.scenes.getActiveScene().tracks.overlay.flatMap((track): TimelineElement[] => track.elements).flatMap((e) => (e.type === "caption" ? e.words : []));
	expect(spoken.map((word) => [word.text, word.startTime / SECOND, word.endTime / SECOND])).toEqual([["before", 0, 1], ["half", 1, 1.5], ["after", 1.5, 2]]);
});

test("trim at the start: the only caption of a film loses the words that went away, and a caption of a voice behind the film stays in time", async () => {
	const editor = EditorCore.getInstance();
	await pickFilms({ lengths: [6] });
	putBeside({ tracks: { caption: [["talk", 0, 6]] } });
	const captions = () => editor.scenes.getActiveScene().tracks.overlay.flatMap((track): TimelineElement[] => track.elements).map(({ name, startTime, duration, trimStart }) => [name, startTime / SECOND, duration / SECOND, trimStart / SECOND]);
	trim(0, "start", 2);
	expect(captions()).toEqual([["talk", 0, 4, 2]]);
	trim(0, "start", -2);
	expect(captions()).toEqual([["talk", 0, 6, 0]]);

	// The voice starts on the first clip and goes on behind the film.
	putBeside({ tracks: { caption: [["word", 3, 1], ["behind", 7, 1]], audio: [["voice", 0, 9]] } });
	const { tracks } = editor.scenes.getActiveScene();
	editor.timeline.updateTracks({ ...tracks, main: { ...tracks.main, elements: tracks.main.elements.map((e) => ({ ...e, params: { ...e.params, muted: true } })) } });
	trim(0, "start", 1);
	expect(places()).toEqual({ word: [3, 1], behind: [7, 1], voice: [0, 9] });
});

test("the shortest clip gets its beginning back: of two texts on it, none grows over the next clip", async () => {
	await pickFilms({ lengths: [6, 5] });
	trim(0, "start", 2);
	putBeside({ tracks: { text: [["one", 1, 1], ["two", 3, 1], ["next", 4.5, 1]] } });
	// One frame is left, and both texts are on it.
	trim(0, "end", 0);
	trim(0, "start", -1);
	expect(mainRow()).toEqual([[0, 31 / 30], [31 / 30, 5]]);
	expect(places()).toEqual({ one: [1, 0.017], two: [1.017, 0.017], next: [1.533, 1] });
});

test("trim at the start: the captions of a voice beside a silent film lose what the voice loses", async () => {
	const editor = EditorCore.getInstance();
	await pickFilms({ lengths: [6, 5] });
	putBeside({ tracks: { caption: [["gone", 1, 1], ["half", 2, 2], ["word", 4, 1]], audio: [["voice", 1, 5]] } });
	const { tracks } = editor.scenes.getActiveScene();
	editor.timeline.updateTracks({ ...tracks, main: { ...tracks.main, elements: tracks.main.elements.map((e) => ({ ...e, params: { ...e.params, muted: true } })) } });
	expectEdit({ edit: () => trim(0, "start", 3), row: [[0, 3], [3, 5]], after: { half: [0, 1], word: [1, 1], voice: [0, 3] } });
	expect(beginnings()).toEqual({ half: 1, voice: 2 });
});

test("a silent clip gets its beginning back: a caption over the cut does not grow over the captions of the voice", async () => {
	const editor = EditorCore.getInstance();
	await pickFilms({ lengths: [4, 6] });
	trim(1, "start", 6);
	putBeside({ tracks: { caption: [["talk", 3, 1.5], ["voice 1", 5, 1]], audio: [["voice", 0, 8]] } });
	const { tracks } = editor.scenes.getActiveScene();
	editor.timeline.updateTracks({ ...tracks, main: { ...tracks.main, elements: tracks.main.elements.map((e, clip) => (clip ? { ...e, params: { ...e.params, muted: true } } : e)) } });
	trim(1, "start", 2);
	expect(places()).toEqual({ talk: [3, 1.5], "voice 1": [5, 1], voice: [0, 8] });
});

test("trim at the start: the zoom of the clip and of a text stays on the same picture, also behind its last keyframe", async () => {
	const editor = EditorCore.getInstance();
	await pickFilms({ lengths: [6] });
	putBeside({ tracks: { text: [["text", 1, 4]] } });
	const zoom = { "transform.scaleX": { keys: [[0, 1], [2, 3]].map(([seconds, value]) => ({ id: `key-${seconds}`, time: mediaTimeFromSeconds({ seconds }), value, segmentToNext: "linear" as const, tangentMode: "auto" as const })) } };
	const { tracks } = editor.scenes.getActiveScene();
	editor.timeline.updateTracks({
		...tracks,
		main: { ...tracks.main, elements: tracks.main.elements.map((e) => ({ ...e, animations: zoom })) },
		overlay: tracks.overlay.map((track) => (track.type === "text" ? { ...track, elements: track.elements.map((e) => ({ ...e, animations: zoom })) } : track)),
	});
	const keys = () => {
		const { main, overlay } = editor.scenes.getActiveScene().tracks;
		return [main.elements[0], overlay[0].elements[0]].map(({ animations }) => JSON.parse(JSON.stringify(animations))["transform.scaleX"].keys.map(({ time, value }: { time: number; value: number }) => [time / SECOND, value]));
	};
	trim(0, "start", 1);
	expect(keys()).toEqual([[[0, 2], [1, 3]], [[0, 1], [2, 3]]]);
	trim(0, "start", 1);
	expect(keys()).toEqual([[[0, 3]], [[0, 2], [1, 3]]]);
	trim(0, "start", -1);
	expect(keys()).toEqual([[[0, 2], [1, 3]], [[0, 1], [2, 3]]]);
});

test("a clip that ends before its first zoom keyframe keeps the zoom: split, trim at the end", async () => {
	const editor = EditorCore.getInstance();
	await pickFilms({ lengths: [6] });
	const zoom = { "transform.scaleX": { keys: [[2, 2], [4, 3]].map(([seconds, value]) => ({ id: `key-${seconds}`, time: mediaTimeFromSeconds({ seconds }), value, segmentToNext: "linear" as const, tangentMode: "auto" as const })) } };
	const { tracks } = editor.scenes.getActiveScene();
	editor.timeline.updateTracks({ ...tracks, main: { ...tracks.main, elements: tracks.main.elements.map((e) => ({ ...e, animations: zoom })) } });
	const keys = () =>
		editor.scenes.getActiveScene().tracks.main.elements.map(({ animations }) =>
			JSON.parse(JSON.stringify(animations ?? {}))["transform.scaleX"]?.keys.map(({ time, value }: { time: number; value: number }) => [time / SECOND, value]),
		);
	putLineAt(1);
	splitAtPlayhead({ editor, ref: { trackId: "main", elementId: editor.scenes.getActiveScene().tracks.main.elements[0].id } });
	expect(keys()).toEqual([[[1, 2]], [[1, 2], [3, 3]]]);
	editor.command.undo();
	trim(0, "end", 1);
	expect(keys()).toEqual([[[1, 2]]]);
});

test("drag: each thing goes with its clip, and a text over a cut ends where the clips do not follow each other any more", async () => {
	await pickFilms({ lengths: [2, 4, 5] });
	putBeside({
		tracks: {
			text: [["first", 1, 0.5], ["over the cut", 1.5, 2], ["second", 4, 1], ["over cut 2", 5, 3], ["end card", 11, 1]],
			caption: [["a", 0, 2], ["b", 2, 4], ["c", 6, 5]],
			video: [["layer", 7, 1]],
			audio: [["sound 1", 0, 1], ["sound 2", 1, 3], ["sound 3", 5, 4]],
		},
	});
	expectEdit({
		edit: () => order([1, 2, 0]),
		row: [[0, 4], [4, 5], [9, 2]],
		after: {
			second: [2, 1],
			"over cut 2": [3, 3],
			first: [10, 0.5],
			"over the cut": [10.5, 0.5],
			"end card": [11, 1],
			b: [0, 4],
			c: [4, 5],
			a: [9, 2],
			layer: [5, 1],
			"sound 3": [3, 4],
			"sound 1": [9, 1],
			"sound 2": [10, 1],
		},
	});
	order([2, 0, 1]);
	expect(places()).toMatchObject({ first: [1, 0.5], second: [4, 1], "over cut 2": [5, 3], c: [6, 5], "sound 3": [5, 4] });
});

test("trim to one frame: the texts of this clip get short, the texts of the next clip stay on it", async () => {
	await pickFilms({ lengths: [4, 5] });
	putBeside({ tracks: { text: [["one", 0, 1], ["two", 2, 2], ["next", 4, 1]], video: [["layer", 1, 2]], audio: [["sound", 1, 2]] } });
	expectEdit({
		edit: () => trim(0, "end", 0),
		row: [[0, 1 / 30], [1 / 30, 5]],
		after: { one: [0, 0.017], two: [0.017, 0.017], next: [0.033, 1], layer: [0, 2], sound: [0, 2] },
	});
});

// The captions of a voice over photos lay on other words after each change of the row.
test("the captions of a voice over photos or silent films stay with the voice", async () => {
	const editor = EditorCore.getInstance();
	await pickFilms({ lengths: [2, 4, 5] });
	putBeside({ tracks: { caption: [["one", 0, 2], ["two", 2.5, 2], ["three", 7, 2], ["four", 9.5, 1]], audio: [["voice", 0, 10.5]] } });
	const { tracks } = editor.scenes.getActiveScene();
	editor.timeline.updateTracks({ ...tracks, main: { ...tracks.main, elements: tracks.main.elements.map((e) => ({ ...e, params: { ...e.params, muted: true } })) } });
	expectEdit({ edit: () => deleteClip(0), row: [[0, 4], [4, 5]], after: { one: [0, 2], two: [2.5, 2], three: [7, 2], voice: [0, 9] } });
});

test("trim at the end: what was on the clip stays where it was when there is room behind it, and the next clip keeps its things", async () => {
	await pickFilms({ lengths: [6, 5] });
	const edit = ({ tracks, to, after }: { tracks: Parameters<typeof putBeside>[0]["tracks"]; to: number; after: Record<string, number[]> }) => {
		putBeside({ tracks });
		trim(0, "end", to);
		expect(places()).toEqual(after);
		EditorCore.getInstance().command.undo();
	};
	edit({ tracks: { text: [["hello", 0.5, 1.5], ["bye", 3.5, 2]] }, to: 3, after: { hello: [0.5, 1.5], bye: [2, 1] } });
	edit({ tracks: { text: [["hello", 1.5, 0.5], ["bye", 4, 1]] }, to: 3, after: { hello: [1.5, 0.5], bye: [2, 1] } });
	edit({ tracks: { text: [["long", 3, 3], ["next", 6.2, 2]] }, to: 1.5, after: { long: [0, 1.5], next: [1.7, 2] } });
	edit({ tracks: { audio: [["sound", 1, 5], ["next", 6.5, 3]] }, to: 2, after: { sound: [1, 1.5], next: [2.5, 3] } });
});

test("a caption on a photo goes with the voice, not with the music or a short sound, and stays as long as it was", async () => {
	const editor = EditorCore.getInstance();
	await pickFilms({ lengths: [4, 4, 4] });
	putBeside({ tracks: { caption: [["one", 1.5, 2], ["two", 4.5, 3]], audio: [["music", 0, 12]] } });
	const { tracks } = editor.scenes.getActiveScene();
	const [music] = tracks.audio;
	const sound = (name: string, start: number, length: number) => ({
		...music,
		id: name,
		elements: [{ ...music.elements[0], id: name, name, startTime: mediaTimeFromSeconds({ seconds: start }), duration: mediaTimeFromSeconds({ seconds: length }) }],
	});
	const silent = tracks.main.elements.map((e) => ({ ...e, params: { ...e.params, muted: true } }));
	editor.timeline.updateTracks({ ...tracks, main: { ...tracks.main, elements: silent }, audio: [music, sound("beep", 4.2, 1)] });
	deleteClip(2);
	expect(places()).toEqual({ one: [1.5, 2], two: [4.5, 3], music: [0, 8], beep: [4.2, 1] });
	editor.command.undo();
	editor.timeline.updateTracks({ ...tracks, main: { ...tracks.main, elements: silent }, audio: [music, sound("voice", 1, 10)] });
	deleteClip(0);
	// What was said over the deleted photo goes with it.
	expect(places()).toEqual({ two: [0.5, 3], music: [0, 8], voice: [0, 7] });
	expect(beginnings()).toEqual({ voice: 3 });
});

// Up to 1.0.25 the app took the music for the voice when the voice was longer than the film.
test.each<[string, () => void, Record<string, number[]>]>([
	["a clip is deleted", () => deleteClip(1), { one: [1, 2], two: [4.5, 1], three: [6, 1.5], four: [9, 2], music: [0, 6], voice: [0, 12] }],
	["the last clip gets shorter", () => trim(2, "end", 7), { one: [1, 2], two: [4.5, 1], three: [6, 1.5], four: [9, 2], music: [0, 7], voice: [0, 12] }],
])("the captions of a voice that is longer than the film and the music stay with the voice: %s", async (_, edit, after) => {
	const editor = EditorCore.getInstance();
	await pickFilms({ lengths: [3, 3, 3] });
	putBeside({ tracks: { caption: [["one", 1, 2], ["two", 4.5, 1], ["three", 6, 1.5], ["four", 9, 2]], audio: [["music", 0, 9]] } });
	const { tracks } = editor.scenes.getActiveScene();
	const [music] = tracks.audio;
	const voice = { ...music, id: "voice", elements: [{ ...music.elements[0], id: "voice", name: "voice", duration: mediaTimeFromSeconds({ seconds: 12 }) }] };
	const silent = tracks.main.elements.map((e) => ({ ...e, params: { ...e.params, muted: true } }));
	editor.timeline.updateTracks({ ...tracks, main: { ...tracks.main, elements: silent }, audio: [music, voice] });
	edit();
	expect(places()).toEqual(after);
});

test("Delete: each word of a caption over the cut stays with its clip", async () => {
	const editor = EditorCore.getInstance();
	await pickFilms({ lengths: [4, 2, 4] });
	putBeside({ tracks: { caption: [["talk", 3, 4]] } });
	const word = (text: string, start: number) => ({ text, startTime: mediaTimeFromSeconds({ seconds: start }), endTime: mediaTimeFromSeconds({ seconds: start + 0.5 }) });
	const { tracks } = editor.scenes.getActiveScene();
	editor.timeline.updateTracks({
		...tracks,
		overlay: tracks.overlay.map((track) => (track.type === "caption" ? { ...track, elements: track.elements.map((e) => ({ ...e, words: [word("first", 0.2), word("deleted", 1.5), word("last", 3.2)] })) } : track)),
	});
	expectEdit({ edit: () => deleteClip(1), row: [[0, 4], [4, 4]], after: { talk: [3, 2] } });
	const [caption] = editor.scenes.getActiveScene().tracks.overlay.flatMap((track) => (track.type === "caption" ? track.elements : []));
	expect(caption.words.map(({ text, startTime }) => [text, startTime / SECOND])).toEqual([["first", 0.2], ["last", 1.2]]);
});

test("a caption of the music on a deleted photo does not push the captions of the later films away from their words", async () => {
	const editor = EditorCore.getInstance();
	await pickFilms({ lengths: [4, 3, 4] });
	putBeside({ tracks: { caption: [["photo", 4.5, 2], ["film", 7, 2], ["film 2", 9, 2]], audio: [["music", 0, 11]] } });
	const { tracks } = editor.scenes.getActiveScene();
	const row = tracks.main.elements.map((e, clip) => (clip === 1 ? { ...e, params: { ...e.params, muted: true } } : e));
	editor.timeline.updateTracks({ ...tracks, main: { ...tracks.main, elements: row } });
	expectEdit({ edit: () => deleteClip(1), row: [[0, 4], [4, 4]], after: { film: [4, 2], "film 2": [6, 2], music: [0, 8] } });
});
