/** The parts of IndexedDB that the adapter uses, with the versions and the waiting of the real one. */
export type FakeDisk = Map<string, { version: number; stores: Map<string, Map<string, { id: string }>> }>;

export function fakeIndexedDB(disk: FakeDisk) {
	const open = new Map<string, Set<{ onversionchange?: () => void }>>();
	const later = (run: () => void) => { setTimeout(run, 0); };
	const answer = <T>(result: T) => {
		const request: { result: T; onsuccess?: () => void } = { result };
		later(() => request.onsuccess?.());
		return request;
	};
	return {
		databases: async () => [...disk].map(([name, { version }]) => ({ name, version })),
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
							get: (id: string) => answer(rows.get(id)),
							getAll: () => answer([...rows.values()]),
							getAllKeys: () => answer([...rows.keys()]),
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
