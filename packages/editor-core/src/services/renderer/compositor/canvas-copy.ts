let answer: boolean | null = null;

/**
 * May a film frame go from its canvas to the graphics card with the browser's
 * own copy (`texSubImage2D` / `copyExternalImageToTexture`)? One answer for
 * the life of the page. "No" means the old way: read the pixels, then upload.
 *
 * - Chrome (Android): 0.8 ms and not 2.1 ms for a 540x960 frame, equal pixels.
 * - WebKit (iPhone): no. Its copy from a canvas is slower than the old way
 *   (4 ms and 3 ms), with equal pixels.
 * - WebGL drivers of phones are not all good: on WebGL a test picture goes
 *   the same way first and must come back with the same colours.
 */
export function isCanvasCopyGood({ compositorCanvas }: { compositorCanvas: HTMLCanvasElement }): boolean {
	answer ??= testCanvasCopy({ compositorCanvas });
	return answer;
}

/** `isCanvasCopyGood` without the kept answer. */
export function testCanvasCopy({ compositorCanvas }: { compositorCanvas: HTMLCanvasElement }): boolean {
	return (
		/Chrome\//.test(navigator.userAgent) &&
		// The compositor's canvas has a WebGL context only on the WebGL backend.
		(!compositorCanvas.getContext("webgl2") || copiesColoursOnWebGl())
	);
}

/** Each colour fills one quarter of the test picture. */
const COLOURS = [
	[200, 30, 60],
	[10, 220, 90],
	[40, 70, 250],
	[255, 255, 255],
] as const;
/** The Android web view draws a canvas under 128x129 pixels without the graphics
 *  card. A smaller test picture would not go the way of a film frame. */
const QUARTER_PX = 128;

function copiesColoursOnWebGl(): boolean {
	try {
		const size = QUARTER_PX * 2;
		const picture = document.createElement("canvas");
		picture.width = picture.height = size;
		// Opaque, like the canvases of the film library.
		const context = picture.getContext("2d", { alpha: false });
		const gl = document.createElement("canvas").getContext("webgl2");
		if (!context || !gl) return false;
		COLOURS.forEach(([r, g, b], index) => {
			context.fillStyle = `rgb(${r} ${g} ${b})`;
			context.fillRect((index % 2) * QUARTER_PX, (index >> 1) * QUARTER_PX, QUARTER_PX, QUARTER_PX);
		});

		const texture = gl.createTexture();
		gl.bindTexture(gl.TEXTURE_2D, texture);
		gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, size, size);
		gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, size, size, gl.RGBA, gl.UNSIGNED_BYTE, picture);
		gl.bindFramebuffer(gl.FRAMEBUFFER, gl.createFramebuffer());
		gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
		const pixel = new Uint8Array(4);
		const good = COLOURS.every((colour, index) => {
			const x = (index % 2) * QUARTER_PX + QUARTER_PX / 2;
			const y = (index >> 1) * QUARTER_PX + QUARTER_PX / 2;
			gl.readPixels(x, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
			return pixel[3] === 255 && colour.every((value, channel) => Math.abs(value - pixel[channel]) <= 1);
		});
		const failed = gl.getError() !== gl.NO_ERROR;
		gl.getExtension("WEBGL_lose_context")?.loseContext();
		return good && !failed;
	} catch {
		return false;
	}
}
