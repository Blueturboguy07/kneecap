import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { partOf } from "@/test-support/part-of";
import { EditorCore } from "@/core";
import { fakeIndexedDB, type FakeDisk } from "@/services/storage/__tests__/fake-indexeddb";
import { OPFSAdapter } from "@/services/storage/opfs-adapter";

const real = globalThis.indexedDB;
let disk: FakeDisk;
beforeEach(() => {
	disk = new Map();
	globalThis.indexedDB = partOf<IDBFactory>(fakeIndexedDB(disk));
	for (const level of ["error", "warn"] as const) spyOn(console, level).mockImplementation(() => {});
	EditorCore.reset();
});
afterEach(() => {
	mock.restore();
	EditorCore.reset();
	globalThis.indexedDB = real;
});

const onPhone = (id: string) => ({ id, name: `${id}.mov`, type: "video", url: `capacitor://localhost/_capacitor_file_/x/Proxies/${id}.mp4` });
const load = async ({ rows, get }: { rows: { id: string }[]; get: (key: string) => Promise<File | null> }) => {
	disk.set("video-editor-media-p1", { version: 1, stores: new Map([["media-metadata", new Map(rows.map((row) => [row.id, row]))]]) });
	spyOn(OPFSAdapter.prototype, "get").mockImplementation(get);
	const { media } = EditorCore.getInstance();
	await media.loadProjectMedia({ projectId: "p1" });
	return { ids: media.getAssets().map(({ id }) => id), unreadable: media.unreadable };
};
const stopped = (bad: string) => async (key: string) => {
	if (key === bad) throw new Error("InvalidStateError: Context has stopped");
	return new File(["x"], key);
};

// Up to 1.0.25 one error emptied the whole media list of the project, and the app said nothing.
test("one file that cannot be read does not take the others away", async () => {
	const rows = ["a", "b", "c"].map((id) => ({ id, name: id, type: "image" }));
	expect(await load({ rows, get: stopped("b") })).toEqual({ ids: ["a", "c"], unreadable: 1 });
	expect(await load({ rows, get: stopped("none") })).toEqual({ ids: ["a", "b", "c"], unreadable: 0 });
	expect(await load({ rows, get: async (key) => (key === "a" ? null : new File(["x"], key)) })).toEqual({ ids: ["b", "c"], unreadable: 1 });
});

test("an import on the phone is there also when its empty stand-in cannot be read", async () => {
	expect(await load({ rows: ["a", "b"].map(onPhone), get: stopped("b") })).toEqual({ ids: ["a", "b"], unreadable: 0 });
});

test("a media list that cannot be read counts too", async () => {
	globalThis.indexedDB.open = () => {
		throw new Error("UnknownError: the database did not open");
	};
	expect(await load({ rows: [], get: async () => null })).toEqual({ ids: [], unreadable: 1 });
});
