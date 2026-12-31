import { afterEach, describe, expect, test } from "bun:test";
import { OPFSAdapter } from "../opfs-adapter";

// WebKit of iOS 17 answers getDirectoryHandle and getFileHandle through a weak pointer to the folder handle
// (FileSystemDirectoryHandle.cpp in Safari 17.0, 17.2 and 17.4; 18.0 has it no more). Bun has the same
// JavaScript engine, so this store does the same.
class Folder {
	getDirectoryHandle() {
		return answer(new WeakRef(this), () => new Folder());
	}
	getFileHandle() {
		return answer(new WeakRef(this), () => ({ getFile: async () => new File([], "a") }));
	}
}
async function answer<T>(folder: WeakRef<Folder>, make: () => T): Promise<T> {
	await new Promise((done) => setTimeout(done, 5));
	Bun.gc(true);
	if (!folder.deref()) throw new DOMException("Context has stopped", "InvalidStateError");
	return make();
}
const before = Object.getOwnPropertyDescriptor(navigator, "storage");

describe("OPFSAdapter on iOS 17", () => {
	afterEach(() => {
		if (before) Object.defineProperty(navigator, "storage", before);
		else Reflect.deleteProperty(navigator, "storage");
	});

	test("photos chosen together are stored and read, also when the memory is cleaned up meanwhile", async () => {
		Object.defineProperty(navigator, "storage", { configurable: true, value: { getDirectory: async () => new Folder() } });
		const store = new OPFSAdapter("media-files-p1");
		const keys = ["1", "2", "3", "4"];
		const saved = await Promise.allSettled(keys.map((key) => store.set({ key, value: new File([], key) })));
		const read = await Promise.allSettled(keys.map((key) => store.get(key)));
		expect([...saved, ...read].filter((r) => r.status === "rejected").map((r) => String(r.reason))).toEqual([]);
	});
});
