import { describe, expect, test } from "bun:test";
import type { TextElement } from "@/timeline";
import { measureTextElement } from "../measure-element";
import { wrapTextLines } from "../primitives";

/** Each letter is 10 wide. */
const wrap = (content: string, maxWidth: number) =>
	wrapTextLines({ content, maxWidth, measure: (line) => Array.from(new Intl.Segmenter().segment(line)).length * 10 });

describe("a long line of text wraps at the width of the project", () => {
	test("between words; a line that fits stays as it is", () => {
		expect(wrap("five things I learned", 110)).toEqual(["five things", "I learned"]);
		expect(wrap("  two  spaces ", 140)).toEqual(["  two  spaces "]);
		expect(wrap("a line\n\nand a longer line", 100)).toEqual(["a line", "", "and a", "longer", "line"]);
		expect(wrap("", 100)).toEqual([""]);
	});
	test("a word that is too long breaks, and an emoji stays whole", () => {
		expect(wrap("so incomprehensible it is", 80)).toEqual(["so", "incompre", "hensible", "it is"]);
		expect(wrap("👨‍👩‍👧👍🏽👨‍👩‍👧", 20)).toEqual(["👨‍👩‍👧👍🏽", "👨‍👩‍👧"]);
		// Bigger than the project: one letter in each line.
		expect(wrap("abc", 5)).toEqual(["a", "b", "c"]);
	});
	test("a bigger or a turned text uses the room that it has", () => {
		const lines = (params: Record<string, number | string>) => {
			const ctx = { save() {}, restore() {}, measureText: (line: string) => ({ width: line.length * 100 }) };
			const element = { type: "text", params: { content: "ten letter", ...params } } as unknown as TextElement;
			return measureTextElement({ element, canvasWidth: 1080, canvasHeight: 1920, localTime: 0, ctx: ctx as never }).lines;
		};
		expect(lines({})).toEqual(["ten letter"]);
		expect(lines({ "transform.scaleX": 1.2 })).toEqual(["ten", "letter"]);
		expect(lines({ "transform.scaleX": 1.8, "transform.rotate": 90 })).toEqual(["ten letter"]);
		// Left: the line starts at the position of the text, in the middle of the video or near its left side.
		expect(lines({ textAlign: "left" })).toEqual(["ten", "lette", "r"]);
		expect(lines({ textAlign: "left", "transform.positionX": -500 })).toEqual(["ten letter"]);
		expect(lines({ textAlign: "right", "transform.positionX": 500 })).toEqual(["ten letter"]);
	});
});
