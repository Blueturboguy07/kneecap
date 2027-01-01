import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { partOf } from "@/test-support/part-of";
import { EditorCore } from "@/core";
import { Command } from "@/commands/base-command";
import { fakeIndexedDB } from "@/services/storage/__tests__/fake-indexeddb";

const real = globalThis.indexedDB;
beforeEach(() => {
	globalThis.indexedDB = partOf<IDBFactory>(fakeIndexedDB(new Map()));
	spyOn(console, "error").mockImplementation(() => {});
	EditorCore.reset();
});
afterEach(() => {
	mock.restore();
	EditorCore.reset();
	globalThis.indexedDB = real;
});

// The steps of project 1 stayed in the list when project 2 opened. Undo in project 2 then went on with them: it put
// clips of project 1 into project 2, and it took the photos of project 1 out of the store.
test("Undo does not reach the steps of the project that was open before", async () => {
	const editor = EditorCore.getInstance();
	const undone: string[] = [];
	const step = (name: string) =>
		editor.command.push({
			command: new (class extends Command {
				execute() {
					return undefined;
				}
				undo() {
					undone.push(name);
				}
			})(),
		});

	const first = await editor.project.createNewProject({ name: "Project 1" });
	step("project 1");
	await editor.project.createNewProject({ name: "Project 2" });
	expect(editor.command.canUndo()).toBe(false);

	step("project 2");
	step("project 2, undone");
	editor.command.undo();
	await editor.project.loadProject({ id: first }).catch(() => {});
	expect(editor.command.canUndo()).toBe(false);
	expect(editor.command.canRedo()).toBe(false);
	editor.command.undo();
	expect(undone).toEqual(["project 2, undone"]);
});
