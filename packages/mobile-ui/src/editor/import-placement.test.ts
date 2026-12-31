import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { EditorCore, type TProject } from "@kneecap/editor-core";
import { mediaTimeFromSeconds, ZERO_MEDIA_TIME } from "@kneecap/editor-core/wasm";
import { getNativeBridge, type NativeBridge } from "@kneecap/native-bridge";
import { importAndPlaceMedia } from "./actions";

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

/** The person picks films of 2, 3 and 4 seconds with "+". */
async function pickThreeFilms() {
	bridge.pickMedia = async () =>
		[2, 3, 4].map((seconds) => ({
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
	spyOn(editor.timeline, "deleteElements").mockImplementation(() => {});
	spyOn(console, "error").mockImplementation(() => {});
	expect(await importAndPlaceMedia({ editor, onFault: () => {} })).toBe(3);
	const { main, overlay } = editor.scenes.getActiveScene().tracks;
	expect(overlay).toHaveLength(0);
	return main.elements.map((e) => [Number(e.startTime) / SECOND, Number(e.duration) / SECOND]);
}

// Report d393fb94 ("drops fps"): films picked together all started at the playhead. Only the first
// one got a place on the main track. Each other film became a full-size layer on top, so the phone
// decoded and drew all of them for each frame.
test("films picked together go one after the other on the main track", async () => {
	expect(await pickThreeFilms()).toEqual([
		[0, 2],
		[2, 3],
		[5, 4],
	]);
});

// The first clip of an empty main track goes to 0:00, also when the playhead is later.
test("films picked together leave no black gap when the playhead is not at 0:00", async () => {
	spyOn(EditorCore.getInstance().playback, "getCurrentTime").mockReturnValue(mediaTimeFromSeconds({ seconds: 3 }));
	expect(await pickThreeFilms()).toEqual([
		[0, 2],
		[2, 3],
		[5, 4],
	]);
});
