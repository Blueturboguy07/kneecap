import { afterEach, beforeEach, expect, test } from "bun:test";
import { IndexedDBAdapter } from "../indexeddb-adapter";

/** The parts of IndexedDB that the adapter uses, with the versions and the waiting of the real one. */
function fakeIndexedDB(disk: Map<string, { version: number; stores: Map<string, Map<string, { id: string }>> }>) {
	const open = new Map<string, Set<{ onversionchange?: () => void }>>();
	const later = (run: () => void) => { setTimeout(run, 0); };
	const answer = <T>(result: T) => {
		const request: { result: T; onsuccess?: () => void } = { result };
		later(() => request.onsuccess?.());
		return request;
	};
	return {
		open(name: string, version?: number) {
			const request: Record<string, any> = {};
			later(function start() {
				const old = disk.get(name)?.version ?? 0;
				const next = version ?? (old || 1);
				if (next < old) { request.error = new Error("VersionError"); return request.onerror(); }
				const others = open.get(name) ?? new Set();
				open.set(name, others);
				if (next > old && others.size) { for (const db of [...others]) db.onversionchange?.(); if (others.size) return later(start); }
				const data = disk.get(name) ?? { version: next, stores: new Map() };
				disk.set(name, data);
				const db = {
					version: next,
					objectStoreNames: { contains: (store: string) => data.stores.has(store) },
					createObjectStore: (store: string) => { data.stores.set(store, new Map()); },
					close: () => { others.delete(db); },
					onversionchange: undefined,
					transaction: ([store]: string[]) => {
						const rows = data.stores.get(store);
						if (!rows) throw new Error("One of the specified object stores was not found.");
						return { objectStore: () => ({
							put: (row: { id: string }) => { rows.set(row.id, row); return answer(undefined); },
							getAll: () => answer([...rows.values()]),
						}) };
					},
				};
				others.add(db);
				data.version = next;
				request.result = db;
				if (next > old) request.onupgradeneeded({ target: request });
				request.onsuccess();
			});
			return request;
		},
	};
}

const real = globalThis.indexedDB;
let disk: Parameters<typeof fakeIndexedDB>[0];
beforeEach(() => { disk = new Map(); globalThis.indexedDB = fakeIndexedDB(disk) as unknown as IDBFactory; });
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
