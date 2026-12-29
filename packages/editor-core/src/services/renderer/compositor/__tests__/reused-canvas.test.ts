import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import * as wasm from "opencut-wasm";
import { CanvasRenderer } from "../../canvas-renderer";
import { BlurBackgroundNode } from "../../nodes/blur-background-node";
import { RootNode } from "../../nodes/root-node";
import { VideoNode } from "../../nodes/video-node";
import { buildFrameDescriptor } from "../frame-descriptor";
import { wasmCompositor } from "../wasm-compositor";

// Report d393fb94 ("drops fps"): the video cache draws its frames into 3 canvases, one after the
// other. Every third film frame is a new picture in the same canvas object. The compositor compared
// only the object, so it kept the old picture: at speed 3x the preview stood still.

const realCanvas = globalThis.OffscreenCanvas;
const size = { width: 90, height: 160 };
const transform = { position: { x: 0, y: 0 }, scaleX: 1, scaleY: 1, rotate: 0 };
const film = {
	url: "",
	file: new File([], "film.mp4"),
	mediaId: "film",
	duration: 1,
	timeOffset: 0,
	trimStart: 0,
	trimEnd: 0,
};
let uploads: string[] = [];

beforeEach(() => {
	uploads = [];
	Object.assign(globalThis, {
		OffscreenCanvas: class {
			width: number;
			height: number;
			constructor(...[width, height]: [number, number]) {
				this.width = width;
				this.height = height;
			}
			getContext() {
				return { clearRect() {}, drawImage() {} };
			}
		},
	});
	spyOn(wasm, "uploadTexture").mockImplementation(({ id }: { id: string }) => {
		uploads.push(id.split(":").at(-1) ?? id);
	});
	spyOn(wasm, "releaseTexture").mockImplementation(() => {});
});

afterEach(() => {
	wasmCompositor.syncTextures([]);
	mock.restore();
	globalThis.OffscreenCanvas = realCanvas;
});

async function show({ source, sourceTime }: { source: OffscreenCanvas; sourceTime: number }) {
	const video = new VideoNode({ ...film, transform, opacity: 1 });
	video.resolved = {
		localTime: 0,
		transform,
		opacity: 1,
		effectPasses: [],
		source,
		sourceTime,
		sourceWidth: size.width,
		sourceHeight: size.height,
	};
	const blur = new BlurBackgroundNode({ ...film, mediaType: "video", blurIntensity: 1 });
	blur.resolved = { backdropSource: { source, sourceTime, ...size }, passes: [] };
	const { textures } = await buildFrameDescriptor({
		node: new RootNode({ duration: 1 }).add(blur).add(video),
		renderer: new CanvasRenderer({ ...size, fps: { numerator: 30, denominator: 1 } }),
	});
	uploads = [];
	wasmCompositor.syncTextures(textures);
	return uploads;
}

test("a new film frame in the same canvas is shown, and a frozen frame costs nothing", async () => {
	const canvas = new OffscreenCanvas(size.width, size.height);
	expect(await show({ source: canvas, sourceTime: 0 })).toEqual(["blur-background", "source"]);
	expect(await show({ source: canvas, sourceTime: 0 })).toEqual([]);
	expect(await show({ source: canvas, sourceTime: 0.1 })).toEqual(["blur-background", "source"]);
});
