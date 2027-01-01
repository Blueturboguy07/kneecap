import { afterEach, beforeEach, expect, test } from "bun:test";
import { partOf } from "@/test-support/part-of";
import { removeUnusedMedia } from "@/media/native-import";
import { fakeIndexedDB, type FakeDisk } from "./fake-indexeddb";

const real = globalThis.indexedDB;
let disk: FakeDisk;
beforeEach(() => { disk = new Map(); globalThis.indexedDB = partOf<IDBFactory>(fakeIndexedDB(disk)); });
afterEach(() => { globalThis.indexedDB = real; });

const id = (n: number) => `0000000${n}-ABCD-4ABC-8ABC-0123456789AB`;
const table = ({ name, store, rows }: { name: string; store: string; rows: { id: string }[] }) =>
	disk.set(name, { version: 1, stores: new Map([[store, new Map(rows.map((row) => [row.id, row]))]]) });
const media = ({ project, rows }: { project: string; rows: Record<string, unknown>[] }) =>
	table({ name: `video-editor-media-${project}`, store: "media-metadata", rows: rows.map((row, i) => ({ id: `asset-${i}`, ...row })) });
const run = async (stored: string[]) => {
	const removed: string[] = [];
	await removeUnusedMedia({ stored, removeMedia: async ({ ids }) => removed.push(...ids) });
	return removed;
};

test("only the files that no project names go away", async () => {
	const clip = { mediaId: "asset-0", name: `${id(5)}.heic` };
	table({ name: "video-editor-projects", store: "projects", rows: [{ id: "p1" }, { id: "p2", scenes: [{ tracks: { main: { elements: [clip] } } }] } as { id: string }] });
	media({ project: "p1", rows: [
		{ nativeRelativePath: `Proxies/${id(1)}.mp4`, sourceNativeRelativePath: `Media/${id(1)}.MOV` },
		// Before the relative paths: only the address in an older folder of the app.
		{ url: `capacitor://localhost/_capacitor_file_/var/mobile/X/Library/Application Support/kneecap/Media/${id(2).toLowerCase()}.jpg` },
	] });
	media({ project: "p2", rows: [{ thumbnailNativeRelativePath: `Thumbnails/${id(3)}/0.jpg` }] });
	// The list of a project that the app does not show.
	media({ project: "gone", rows: [{ nativeRelativePath: `Media/${id(4)}.png` }] });
	expect(await run([1, 2, 3, 4, 5, 6, 7].map(id))).toEqual([id(6), id(7)]);
});

test("a phone where no import worked has no project: all its lost copies go away", async () => {
	table({ name: "video-editor-projects", store: "projects", rows: [] });
	expect(await run([id(1), id(2)])).toEqual([id(1), id(2)]);
});

test("nothing goes away when one media list cannot be read", async () => {
	table({ name: "video-editor-projects", store: "projects", rows: [{ id: "p1" }] });
	media({ project: "p1", rows: [{ nativeRelativePath: `Media/${id(1)}.png` }] });
	const { open } = globalThis.indexedDB;
	globalThis.indexedDB.open = (name, version) => {
		if (name !== "video-editor-projects") throw new Error("UnknownError: the database did not open");
		return open(name, version);
	};
	const removed: string[] = [];
	const work = removeUnusedMedia({ stored: [id(1), id(2)], removeMedia: async ({ ids }) => removed.push(...ids) });
	expect(work).rejects.toThrow("did not open");
	await work.catch(() => {});
	expect(removed).toEqual([]);
});
