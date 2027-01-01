import { afterEach, beforeEach, expect, test } from "bun:test";
import { partOf } from "@/test-support/part-of";
import { IndexedDBAdapter } from "../indexeddb-adapter";
import { fakeIndexedDB, type FakeDisk } from "./fake-indexeddb";

const real = globalThis.indexedDB;
let disk: FakeDisk;
beforeEach(() => { disk = new Map(); globalThis.indexedDB = partOf<IDBFactory>(fakeIndexedDB(disk)); });
afterEach(() => { globalThis.indexedDB = real; });
const projects = () => new IndexedDBAdapter<{ id: string; name: string }>({ dbName: "projects", storeName: "projects" });

test("a new phone gets the database in version 1", async () => {
	await projects().set({ key: "a", value: { id: "a", name: "A" } });
	expect(disk.get("projects")?.version).toBe(1);
	expect(await projects().getAll()).toEqual([{ id: "a", name: "A" }]);
});

test("a database that lost its store gets it back, and later starts read the projects", async () => {
	disk.set("projects", { version: 1, stores: new Map() });
	const first = projects();
	// The start of the app reads the list while something else saves.
	expect((await Promise.all([first.getAll(), projects().getAll(), first.set({ key: "a", value: { id: "a", name: "A" } })]))[1]).toEqual([]);
	expect(disk.get("projects")?.version).toBe(2);
	expect(await projects().getAll()).toEqual([{ id: "a", name: "A" }]);
});
