import { afterEach, beforeEach, expect, test } from "bun:test";
import { deleteProjectsWithMedia, removeUnusedMedia } from "@/media/native-import";
import { storageService } from "../service";
import { fakeIndexedDB, type FakeDisk } from "./fake-indexeddb";

const real = globalThis.indexedDB;
const use = (value: unknown) => Object.defineProperty(globalThis, "indexedDB", { value, configurable: true, writable: true });
let disk: FakeDisk;
let removed: string[];
beforeEach(() => {
	disk = new Map();
	removed = [];
	use(fakeIndexedDB(disk));
});
afterEach(() => {
	use(real);
});

const id = (n: number) => `0000000${n}-ABCD-4ABC-8ABC-0123456789AB`;
type Row = Record<string, unknown> & { id: string };
const table = ({ name, store, rows }: { name: string; store: string; rows: Row[] }) =>
	disk.set(name, { version: 1, stores: new Map([[store, new Map(rows.map((row) => [row.id, row]))]]) });
const projects = (rows: Row[]) => table({ name: "video-editor-projects", store: "projects", rows });
const media = ({ project, rows }: { project: string; rows: Row[] }) =>
	table({ name: `video-editor-media-${project}`, store: "media-metadata", rows });
const clip = (mediaId: string) => ({ scenes: [{ tracks: { main: { elements: [{ type: "video", mediaId }] } } }] });
const removeMedia = async ({ ids }: { ids: string[] }) => removed.push(...ids);

/** Home, "Delete". The files that went away. */
const deleteProject = async (project: string) => {
	removed = [];
	const deleteProjects = async ({ ids }: { ids: string[] }) => {
		for (const projectId of ids) {
			disk.get("video-editor-projects")?.stores.get("projects")?.delete(projectId);
			media({ project: projectId, rows: [] });
		}
	};
	await deleteProjectsWithMedia({ editor: { project: { deleteProjects } }, ids: [project], removeMedia });
	expect(disk.get("video-editor-projects")?.stores.get("projects")?.has(project)).toBe(false);
	return removed.filter((file) => file.startsWith("0000000")).sort();
};

test("a file goes only when two starts found no project for it", async () => {
	projects([]);
	const first = await removeUnusedMedia({ stored: [id(1), id(2)], unusedBefore: [], removeMedia });
	expect(first).toEqual([id(1), id(2)]);
	expect(removed).toEqual([]);
	// The first start did not see the project of file 1.
	media({ project: "p1", rows: [{ id: "a", nativeRelativePath: `Media/${id(1)}.png` }] });
	expect(await removeUnusedMedia({ stored: [id(1), id(2), id(3)], unusedBefore: first, removeMedia })).toEqual([id(3)]);
	expect(removed).toEqual([id(2)]);
});

test("nothing goes away when nothing names the file of a clip", async () => {
	projects([{ id: "p1", ...clip("a") }]);
	media({ project: "p1", rows: [] });
	const notListed = removeUnusedMedia({ stored: [id(1)], removeMedia }).catch((error) => error.message);
	expect(await notListed).toBe("The clip a is not in the media lists");
	media({ project: "p1", rows: [{ id: "a", name: "IMG_0001.JPG", size: 0 }] });
	const noName = removeUnusedMedia({ stored: [id(1)], removeMedia }).catch((error) => error.message);
	expect(await noName).toBe("The media a names no file");
	expect(removed).toEqual([]);
});

test("Delete of a project removes its files, but not a file that a copy or another project uses", async () => {
	projects([{ id: "p1", ...clip("a") }, { id: "copy", ...clip("a") }, { id: "p2" }]);
	const shared = { id: "a", nativeRelativePath: `Proxies/${id(1)}.mp4`, sourceNativeRelativePath: `Media/${id(1)}.MOV` };
	media({ project: "p1", rows: [shared, { id: "b", nativeRelativePath: `Media/${id(2).toLowerCase()}.png` }] });
	media({ project: "copy", rows: [shared] });
	media({ project: "p2", rows: [{ id: "c", nativeRelativePath: `Media/${id(3)}.png` }] });
	expect(await deleteProject("p1")).toEqual([id(2)]);
	expect(await deleteProject("copy")).toEqual([id(1)]);
	expect(await deleteProject("p2")).toEqual([id(3)]);
});

test("Delete removes the project but no file when another project is damaged", async () => {
	projects([{ id: "p1" }, { id: "p2", ...clip("a") }]);
	media({ project: "p1", rows: [{ id: "b", nativeRelativePath: `Media/${id(1)}.png` }] });
	expect(await deleteProject("p1")).toEqual([]);
});

test("the search leaves out the pictures in the records", async () => {
	projects([{ id: "p1", metadata: { thumbnail: `data:image/png;base64,${id(1)}` } }]);
	expect(await storageService.uuidsInUse()).toEqual(new Set());
});
