import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { partOf } from "../../../editor-core/src/test-support/part-of";
import { EditorCore } from "@kneecap/editor-core";
import { getExportSize } from "@kneecap/editor-core/edl";
import { FONT_SIZE_SCALE_REFERENCE } from "@kneecap/editor-core/text/typography";
import { fakeIndexedDB } from "../../../editor-core/src/services/storage/__tests__/fake-indexeddb";
import { createTextProject, insertTextElement, isVideoEmpty, setElementParam, setExportResolution } from "./actions";

const real = globalThis.indexedDB;
beforeEach(() => {
	Object.assign(globalThis, { indexedDB: fakeIndexedDB(new Map()) });
	spyOn(console, "error").mockImplementation(() => {});
	EditorCore.reset();
});
afterEach(() => {
	mock.restore();
	EditorCore.reset();
	globalThis.indexedDB = real;
});

// Up to 1.0.20 "Start with text" made a wide video (1920 x 1080), and its card on the Projects page cut the words.
test("Start with text makes a tall project, and its text fits the width", async () => {
	const editor = EditorCore.getInstance();
	await createTextProject({ editor, name: "Project 1" });
	const { settings } = editor.project.getActive();
	expect(settings.canvasSize).toEqual({ width: 1080, height: 1920 });
	setExportResolution({ editor, shortSide: 1080 });
	expect(getExportSize({ settings: editor.project.getActive().settings })).toEqual({ width: 1080, height: 1920 });
	const [text] = editor.scenes.getActiveScene().tracks.overlay[0].elements;
	// A letter of the app's own font is about half as wide as the text is high: 20 letters fit, as in a wide project.
	const letter = (Number(text.params.fontSize) * settings.canvasSize.height) / FONT_SIZE_SCALE_REFERENCE / 2;
	expect(letter * 20).toBeLessThanOrEqual(settings.canvasSize.width);
	insertTextElement({ editor, content: "New text" });
	expect(editor.scenes.getActiveScene().tracks.overlay.flatMap((track) => track.elements.map((e) => e.params.fontSize))).toEqual([5, 5]);
	editor.command.undo();
	// One Undo takes the text away. The project was tall from the start, so it stays tall.
	editor.command.undo();
	expect(editor.command.canUndo()).toBe(true);
	editor.command.undo();
	expect(editor.command.canUndo()).toBe(false);
	expect(editor.project.getActive().settings.canvasSize).toEqual({ width: 1080, height: 1920 });
});

test("a video without clips, sounds and words is empty: the editor says it and does not export a black film", async () => {
	const editor = EditorCore.getInstance();
	const isEmpty = () => isVideoEmpty(editor.scenes.getActiveScene().tracks);
	await editor.project.createNewProject({ name: "Project 1" });
	expect(isEmpty()).toBe(true);
	const ref = insertTextElement({ editor, content: "Hello" });
	expect(isEmpty()).toBe(false);
	if (ref) setElementParam({ editor, ref, key: "content", value: " \n" });
	expect(isEmpty()).toBe(true);
	editor.command.undo();
	expect(isEmpty()).toBe(false);
});

test("an empty New project stays wide until its first film comes in", async () => {
	const editor = EditorCore.getInstance();
	await editor.project.createNewProject({ name: "Project 1" });
	expect(editor.project.getActive().settings.canvasSize).toEqual({ width: 1920, height: 1080 });
});

test("Add text is big enough to read when the text on top is tiny, and a wide project keeps the usual size", async () => {
	const editor = EditorCore.getInstance();
	const sizes = () => editor.scenes.getActiveScene().tracks.overlay.flatMap((track) => track.elements.map((e) => e.params.fontSize));
	await createTextProject({ editor, name: "Project 1" });
	insertTextElement({ editor, content: "small", fontSize: 2 });
	insertTextElement({ editor, content: "New text" });
	expect(sizes()).toEqual([5, 2, 5]);
	await editor.project.createNewProject({ name: "Project 2" });
	insertTextElement({ editor, content: "small", fontSize: 8 });
	insertTextElement({ editor, content: "New text" });
	expect(sizes()).toEqual([15, 8]);
});

// Up to 1.0.21 a new text had size 15 in a tall project that started with a film: "New text" was wider than the video.
test("Add text fits the width of a tall project that started with a film, and a text that exists keeps its size", async () => {
	const editor = EditorCore.getInstance();
	const sizes = () => editor.scenes.getActiveScene().tracks.overlay.flatMap((track) => track.elements.map((e) => e.params.fontSize));
	await editor.project.createNewProject({ name: "Project 1", canvasSize: { width: 1080, height: 1920 } });
	insertTextElement({ editor, content: "New text" });
	expect(sizes()).toEqual([5]);
	// An older project: its text has the usual size.
	await editor.project.createNewProject({ name: "Project 2", canvasSize: { width: 1080, height: 1920 } });
	const { main, audio } = editor.scenes.getActiveScene().tracks;
	const old = { id: "old", name: "Text", type: "text" as const, startTime: 0, duration: 600_000, trimStart: 0, trimEnd: 0, params: { content: "Old", fontSize: 15 } };
	editor.timeline.updateTracks({ main, audio, overlay: [{ id: "text", name: "", type: "text", hidden: false, elements: [partOf(old)] }] });
	insertTextElement({ editor, content: "New text" });
	expect(sizes()).toEqual([12, 15]);
	// 4:5 is wide enough for the usual size.
	await editor.project.createNewProject({ name: "Project 3", canvasSize: { width: 1080, height: 1350 } });
	insertTextElement({ editor, content: "New text" });
	expect(sizes()).toEqual([15]);
});
