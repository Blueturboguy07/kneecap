import { describe, expect, test } from "bun:test";
import { partOf } from "../../../editor-core/src/test-support/part-of";
import type { SceneTracks } from "@kneecap/editor-core/timeline";
import { friendlyClipNames, isMachineFileName } from "./clip-names";
import { importedItemName } from "./use-media-import";

function element({ id, type, name, startTime }: { id: string; type: string; name: string; startTime: number }) {
	return { id, type, name, startTime };
}

function tracks({
	main,
	overlay = [],
	audio = [],
}: {
	main: ReturnType<typeof element>[];
	overlay?: ReturnType<typeof element>[][];
	audio?: ReturnType<typeof element>[][];
}): SceneTracks {
	return partOf<SceneTracks>({
		main: { id: "main", elements: main },
		overlay: overlay.map((elements, i) => ({ id: `o${i}`, elements })),
		audio: audio.map((elements, i) => ({ id: `a${i}`, elements })),
	});
}

describe("isMachineFileName", () => {
	test("finds machine-made names", () => {
		expect(isMachineFileName("3F2504E0-4F89-11D3-9A0C-0305E82C3301.jpeg")).toBe(true);
		expect(isMachineFileName("image-3F2504E0-4F89-11D3-9A0C-0305E82C3301.png")).toBe(true);
		expect(isMachineFileName("1000012345.jpg")).toBe(true);
		expect(isMachineFileName("")).toBe(true);
	});

	test("keeps real names", () => {
		expect(isMachineFileName("IMG_0042.HEIC")).toBe(false);
		expect(isMachineFileName("beach.png")).toBe(false);
		expect(isMachineFileName("Upbeat Groove")).toBe(false);
		expect(isMachineFileName("facade.mov")).toBe(false);
	});
});

describe("friendlyClipNames", () => {
	test("numbers each kind in timeline order and keeps real names", () => {
		const uuid = "3F2504E0-4F89-11D3-9A0C-0305E82C3301.jpeg";
		const names = friendlyClipNames({
			tracks: tracks({
				// Out of order on purpose: numbering follows start time.
				main: [element({ id: "v2", type: "video", name: "11111111.mov", startTime: 50 }), element({ id: "v1", type: "video", name: "22222222.mov", startTime: 0 })],
				overlay: [[element({ id: "p1", type: "image", name: uuid, startTime: 0 }), element({ id: "p2", type: "image", name: "beach.png", startTime: 10 }), element({ id: "t1", type: "text", name: "", startTime: 0 })]],
				audio: [[element({ id: "a1", type: "audio", name: "33333333.m4a", startTime: 0 })]],
			}),
		});
		expect(names.get("v1")).toBe("Video 1");
		expect(names.get("v2")).toBe("Video 2");
		expect(names.get("p1")).toBe("Photo 1");
		expect(names.has("p2")).toBe(false);
		expect(names.has("t1")).toBe(false);
		expect(names.get("a1")).toBe("Audio 1");
	});
});

test("the cover of an import shows the name of the film, or its kind and time, never a UUID", () => {
	const fileName = "D8D4E573-C3F5-4016-BB06-FFD02D98F58F.mov";
	expect(importedItemName({ fileName: "IMG_0042.MOV", kind: "video", durationMicros: 12_000_000 })).toBe("IMG_0042.MOV");
	expect(importedItemName({ fileName, kind: "video", durationMicros: 72_400_000 })).toBe("video (1:12)");
	expect(importedItemName({ fileName, kind: "video", durationMicros: 300_000 })).toBe("video (0:01)");
	expect(importedItemName({ fileName: fileName.replace("mov", "heic"), kind: "image", durationMicros: 0 })).toBe("photo");
});
