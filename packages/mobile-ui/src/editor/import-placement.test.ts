import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { EditorCore, type TProject } from "@kneecap/editor-core";
import { mediaTimeFromSeconds, ZERO_MEDIA_TIME } from "@kneecap/editor-core/wasm";
import { getNativeBridge, type NativeBridge } from "@kneecap/native-bridge";
import { storageService } from "../../../editor-core/src/services/storage/service";
import { importAndPlaceMedia, insertTextElement, setMainTrackTransition } from "./actions";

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

/** The main row as [start, length] in seconds. A photo or film on top of it is a fault. */
function mainRow() {
	const { main, overlay } = EditorCore.getInstance().scenes.getActiveScene().tracks;
	expect(overlay.filter((track) => track.type === "video")).toHaveLength(0);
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

test("a text stays at its time, and one Undo takes the whole import back", async () => {
	const editor = EditorCore.getInstance();
	await pickFilms({ lengths: [2, 3] });
	putLineAt(2);
	insertTextElement({ editor, content: "Hello" });
	const before = editor.scenes.getActiveScene().tracks;
	expect(await pickFilms({ lengths: [6, 7] })).toEqual([[0, 2], [2, 6], [8, 7], [15, 3]]);
	expect(editor.scenes.getActiveScene().tracks.overlay).toEqual(before.overlay);
	editor.command.undo();
	expect(editor.scenes.getActiveScene().tracks).toEqual(before);
	expect(editor.media.getAssets()).toHaveLength(2);
	editor.command.redo();
	expect(mainRow()).toEqual([[0, 2], [2, 6], [8, 7], [15, 3]]);
	expect(editor.media.getAssets()).toHaveLength(4);
});

test("a film that the phone could not store leaves no black hole in the row", async () => {
	await pickFilms({ lengths: [2, 3] });
	putLineAt(2);
	await pickFilms({ lengths: [6, 7], lost: 6 });
	await new Promise((resolve) => setTimeout(resolve, 1));
	expect(mainRow()).toEqual([[0, 2], [2, 7], [9, 3]]);
});
