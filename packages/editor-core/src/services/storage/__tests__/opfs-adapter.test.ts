import { afterEach, describe, expect, test } from "bun:test";
import { OPFSAdapter } from "../opfs-adapter";

// The file store of a web view without createWritable: iOS 17 and 18 (report 7f9908ca, iPhone SE, iOS 18.7.8).
const files = new Map<string, File>();
const directory = {
	getDirectoryHandle: async () => directory,
	getFileHandle: async (name: string) => {
		if (!files.has(name)) files.set(name, new File([], name));
		return { getFile: async () => files.get(name) };
	},
};
const before = Object.getOwnPropertyDescriptor(navigator, "storage");

describe("OPFSAdapter on iOS before 26", () => {
	afterEach(() => {
		files.clear();
		if (before) Object.defineProperty(navigator, "storage", before);
		else Reflect.deleteProperty(navigator, "storage");
	});

	test("the empty stand-in of a phone import is stored", async () => {
		Object.defineProperty(navigator, "storage", { configurable: true, value: { getDirectory: async () => directory } });
		const store = new OPFSAdapter("media-files-p1");
		await store.set({ key: "photo-1", value: new File([], "IMG_0001.HEIC") });
		expect((await store.get("photo-1"))?.size).toBe(0);
	});
});
