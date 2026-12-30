import { afterEach, expect, test } from "bun:test";
import { testCanvasCopy } from "../canvas-copy";

const real = { document: globalThis.document, navigator: globalThis.navigator };
const CHROME = "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/140.0.0.0 Mobile Safari/537.36";
const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148";

type Rect = { colour: number[]; x: number; y: number; size: number };

/** The Android web view draws a canvas of this size and more with the graphics card (Chromium, html_canvas_element.cc). */
const GRAPHICS_CARD_PX = 128 * 129;

/** A phone whose WebGL copies a canvas right, or gives black for a canvas that is on the graphics card. */
function phone({ userAgent, copiesBlack = false }: { userAgent: string; copiesBlack?: boolean }) {
	const rects: Rect[] = [];
	let isBlack = false;
	const context2d = {
		fillStyle: "",
		// eslint-disable-next-line opencut/prefer-object-params -- the browser gives this shape
		fillRect(x: number, y: number, size: number) {
			rects.push({ colour: (this.fillStyle.match(/\d+/g) ?? []).map(Number), x, y, size });
		},
	};
	const gl = new Proxy(
		{
			NO_ERROR: 0,
			getError: () => 0,
			getExtension: () => null,
			texSubImage2D: (...args: unknown[]) => {
				// eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- the last argument is the picture
				const { width, height } = args.at(-1) as { width: number; height: number };
				isBlack = copiesBlack && width * height >= GRAPHICS_CARD_PX;
			},
			// eslint-disable-next-line opencut/prefer-object-params -- the browser gives this shape
			readPixels(x: number, y: number, _w: number, _h: number, _f: number, _t: number, pixel: Uint8Array) {
				const rect = rects.find((r) => x >= r.x && x < r.x + r.size && y >= r.y && y < r.y + r.size);
				pixel.set([...(isBlack ? [0, 0, 0] : (rect?.colour ?? [])), 255]);
			},
		} as Record<string, unknown>,
		{ get: (target, name: string) => target[name] ?? (() => ({})) },
	);
	Object.defineProperty(globalThis, "navigator", { value: { userAgent }, configurable: true });
	Object.assign(globalThis, {
		document: { createElement: () => ({ getContext: (kind: string) => (kind === "2d" ? context2d : gl) }) },
	});
}

const compositor = (kind: "webgl" | "webgpu") =>
	// eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- a stand-in with only what the test needs
	({ getContext: () => (kind === "webgl" ? {} : null) }) as unknown as HTMLCanvasElement;

afterEach(() => {
	Object.defineProperty(globalThis, "navigator", { value: real.navigator, configurable: true });
	Object.assign(globalThis, { document: real.document });
});

test("Android: a film frame goes from its canvas to the graphics card", () => {
	phone({ userAgent: CHROME });
	expect(testCanvasCopy({ compositorCanvas: compositor("webgpu") })).toBe(true);
	expect(testCanvasCopy({ compositorCanvas: compositor("webgl") })).toBe(true);
});

test("a phone whose graphics driver copies a black picture keeps the old way", () => {
	phone({ userAgent: CHROME, copiesBlack: true });
	expect(testCanvasCopy({ compositorCanvas: compositor("webgl") })).toBe(false);
});

test("iPhone keeps the old way: it is faster there", () => {
	phone({ userAgent: IPHONE });
	expect(testCanvasCopy({ compositorCanvas: compositor("webgl") })).toBe(false);
});
