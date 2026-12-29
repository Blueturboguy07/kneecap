import type { TCanvasSize } from "./types";

/**
 * The 3:4 frame of a project card, in screen pixels, on the widest phones. The thumbnail
 * fills it (`object-fit: cover`), so a larger thumbnail looks the same and only costs memory.
 */
const CARD_FRAME = { width: 720, height: 960 };

/** The smallest size with the shape of the canvas that fills the card. Never larger than the canvas. */
function getThumbnailSize({ width, height }: TCanvasSize): TCanvasSize {
	const scale = Math.min(1, Math.max(CARD_FRAME.width / width, CARD_FRAME.height / height));
	return { width: Math.round(width * scale), height: Math.round(height * scale) };
}

/**
 * The thumbnail that a project keeps. A full-size PNG of the canvas was 5 MB for each project:
 * each save wrote it again, and Home read the thumbnails of all projects at the same time
 * (report d393fb94).
 */
export function encodeThumbnail({
	source,
	...sourceSize
}: { source: CanvasImageSource } & TCanvasSize): string {
	const canvas = document.createElement("canvas");
	const size = getThumbnailSize(sourceSize);
	canvas.width = size.width;
	canvas.height = size.height;
	const context = canvas.getContext("2d");
	if (!context) throw new Error("No 2D canvas for the project thumbnail");
	context.imageSmoothingQuality = "high";
	context.drawImage(source, 0, 0, size.width, size.height);
	return canvas.toDataURL("image/jpeg", 0.85);
}

/** Versions up to 1.0.14 kept the full-size PNG. */
export function isFullSizeThumbnail(thumbnail: string | undefined): thumbnail is string {
	return Boolean(thumbnail?.startsWith("data:image/png"));
}

export async function shrinkThumbnail({ thumbnail }: { thumbnail: string }): Promise<string> {
	const image = new Image();
	image.src = thumbnail;
	await image.decode();
	return encodeThumbnail({ source: image, width: image.naturalWidth, height: image.naturalHeight });
}
