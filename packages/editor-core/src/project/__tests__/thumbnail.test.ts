import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { EditorCore } from "@/core";
import { buildFixtureProject, buildFixtureScene } from "@/edl/__tests__/fixture";
import type { TProjectMetadata } from "@/project/types";
import { CanvasRenderer } from "@/services/renderer/canvas-renderer";
import { storageService } from "@/services/storage/service";
import { ZERO_MEDIA_TIME } from "@/wasm";

// Report d393fb94: each project card had a full-size PNG of the canvas (5 MB for a 1080 x 1920
// frame), and Home reads the thumbnails of all projects at the same time.

/** A canvas whose data URL tells its format and its size. */
class FakeCanvas {
	width = 300;
	height = 150;
	getContext() {
		return { drawImage() {} };
	}
	toDataURL(type: string) {
		return `data:${type};size=${this.width}x${this.height}`;
	}
}

class FakeImage {
	src = "";
	naturalWidth = 1080;
	naturalHeight = 1920;
	async decode() {}
}

const fakes = { document: { createElement: () => new FakeCanvas() }, OffscreenCanvas: FakeCanvas, Image: FakeImage };
const saved = Object.keys(fakes).map((name) => ({ name, value: Reflect.get(globalThis, name) }));

beforeEach(() => {
	Object.assign(globalThis, fakes);
	EditorCore.reset();
});

afterEach(() => {
	mock.restore();
	for (const { name, value } of saved) Reflect.set(globalThis, name, value);
	EditorCore.reset();
});

async function thumbnailFor(canvasSize: { width: number; height: number }) {
	EditorCore.reset();
	const editor = EditorCore.getInstance();
	const project = buildFixtureProject();
	editor.project.setActiveProject({ project: { ...project, settings: { ...project.settings, canvasSize } } });
	editor.scenes.initializeScenes({ scenes: [buildFixtureScene()], currentSceneId: "scene-1" });
	spyOn(CanvasRenderer.prototype, "renderToCanvas").mockImplementation(async () => {});
	spyOn(editor.save, "flush").mockImplementation(async () => {});
	await editor.project.prepareExit();
	return editor.project.getActive().metadata.thumbnail;
}

test("a closed project gets a JPEG thumbnail that just fills its card, not the full-size PNG", async () => {
	expect(await thumbnailFor({ width: 1080, height: 1920 })).toBe("data:image/jpeg;size=720x1280");
	expect(await thumbnailFor({ width: 1080, height: 1080 })).toBe("data:image/jpeg;size=960x960");
	expect(await thumbnailFor({ width: 1920, height: 1080 })).toBe("data:image/jpeg;size=1707x960");
	// Never larger than the frame.
	expect(await thumbnailFor({ width: 540, height: 960 })).toBe("data:image/jpeg;size=540x960");
});

test("the list makes the full-size thumbnails of older versions small, once", async () => {
	const card = ({ id, thumbnail }: { id: string; thumbnail?: string }): TProjectMetadata => ({
		id,
		name: id,
		thumbnail,
		duration: ZERO_MEDIA_TIME,
		createdAt: new Date(),
		updatedAt: new Date(),
	});
	const old = "data:image/png;base64,old";
	const editor = EditorCore.getInstance();
	Reflect.set(editor.project, "ensureStorageMigrations", async () => {});
	spyOn(storageService, "loadAllProjectsMetadata").mockImplementation(async () => [
		card({ id: "old", thumbnail: old }),
		card({ id: "new", thumbnail: "data:image/jpeg;base64,new" }),
		card({ id: "none" }),
	]);
	const replace = spyOn(storageService, "replaceThumbnail").mockImplementation(async () => true);

	await editor.project.loadAllProjects();
	await new Promise((resolve) => setTimeout(resolve, 20));

	const small = "data:image/jpeg;size=720x1280";
	expect(replace.mock.calls).toEqual([[{ id: "old", from: old, to: small }]]);
	expect(editor.project.getSavedProjects().map((p) => p.thumbnail)).toEqual([small, "data:image/jpeg;base64,new", undefined]);
});
