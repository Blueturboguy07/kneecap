import { afterEach, expect, mock, spyOn, test } from "bun:test";
import type { TProject } from "@/project/types";
import { buildDefaultScene } from "@/timeline/scenes";
import { mediaTimeFromSeconds, ZERO_MEDIA_TIME } from "@/wasm";
import { IndexedDBAdapter } from "../indexeddb-adapter";
import { storageService } from "../service";
import type { SerializedProject } from "../types";
import { fakeIndexedDB } from "./fake-indexeddb";

const real = globalThis.indexedDB;
afterEach(() => {
	mock.restore();
	globalThis.indexedDB = real;
});

// Up to 1.0.19 the transitions were not in the stored project: they were gone when the project opened again.
test("a scene comes back from the storage with all its parts", async () => {
	Object.assign(globalThis, { indexedDB: fakeIndexedDB(new Map()) });
	let stored: SerializedProject | null = null;
	spyOn(IndexedDBAdapter.prototype, "set").mockImplementation(async ({ value }: { value: SerializedProject }) => {
		stored = structuredClone(value);
	});
	spyOn(IndexedDBAdapter.prototype, "get").mockImplementation(async () => stored);

	const scene = {
		...buildDefaultScene({ name: "Main scene", isMain: true }),
		transitions: [{ id: "t1", afterElementId: "clip-1", kind: "fade", duration: mediaTimeFromSeconds({ seconds: 0.5 }) }],
	};
	const date = new Date();
	const project: TProject = {
		metadata: { id: "p1", name: "Project 1", duration: ZERO_MEDIA_TIME, createdAt: date, updatedAt: date },
		scenes: [scene],
		currentSceneId: scene.id,
		settings: { fps: { numerator: 30, denominator: 1 }, canvasSize: { width: 1920, height: 1080 }, background: { type: "color", color: "#000000" } },
		version: 1,
	};
	await storageService.saveProject({ project });
	expect((await storageService.loadProject({ id: "p1" }))?.project.scenes).toEqual([scene]);
});
