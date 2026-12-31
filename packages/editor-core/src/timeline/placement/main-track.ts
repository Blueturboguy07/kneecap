import type { FrameRate } from "opencut-wasm";
import type { SceneTracks, TimelineElement, TimelineTrack, VideoTrack } from "@/timeline";
import { addMediaTime, type MediaTime, mediaTime, roundFrameTicks, ZERO_MEDIA_TIME } from "@/wasm";

export const MAIN_TRACK_NAME = "Main Track";

export function getEarliestMainTrackElement({
	mainTrack,
	excludeElementId,
}: {
	mainTrack: VideoTrack;
	excludeElementId?: string;
}): TimelineElement | null {
	const elements = mainTrack.elements.filter((element) => {
		return !excludeElementId || element.id !== excludeElementId;
	});
	if (elements.length === 0) {
		return null;
	}

	return elements.reduce((earliestElement, element) => {
		return element.startTime < earliestElement.startTime
			? element
			: earliestElement;
	});
}

export function enforceMainTrackStart({
	tracks,
	targetTrackId,
	requestedStartTime,
	excludeElementId,
}: {
	tracks: SceneTracks;
	targetTrackId: string;
	requestedStartTime: MediaTime;
	excludeElementId?: string;
}): MediaTime {
	if (tracks.main.id !== targetTrackId) {
		return requestedStartTime;
	}

	const earliestElement = getEarliestMainTrackElement({
		mainTrack: tracks.main,
		excludeElementId,
	});
	if (!earliestElement) {
		return ZERO_MEDIA_TIME;
	}

	if (requestedStartTime <= earliestElement.startTime) {
		return ZERO_MEDIA_TIME;
	}

	return requestedStartTime;
}

/** The main row with one more clip at `index`: in order of time, one clip after the other from 0:00. */
export function insertIntoMainTrack({
	mainTrack,
	element,
	index,
}: {
	mainTrack: VideoTrack;
	element: VideoTrack["elements"][number];
	index: number;
}): VideoTrack {
	const row = [...mainTrack.elements].sort((a, b) => a.startTime - b.startTime);
	row.splice(index, 0, element);
	let startTime = ZERO_MEDIA_TIME;
	const elements = row.map((clip) => {
		const placed = clip.startTime === startTime ? clip : { ...clip, startTime };
		startTime = addMediaTime({ a: startTime, b: clip.duration });
		return placed;
	});
	return { ...mainTrack, elements };
}

/**
 * The scene with a new main row. Each text, caption, sound and layer moves together with the clip on which it starts. So
 * what starts on a clip that stays also stays, when it is longer than that clip too (a song below the whole film).
 */
export function moveWithMainTrack({
	tracks,
	main,
	fps,
}: {
	tracks: SceneTracks;
	main: VideoTrack;
	fps: FrameRate;
}): SceneTracks {
	const newStarts = new Map(main.elements.map((clip) => [clip.id, clip.startTime]));
	const row = tracks.main.elements
		.map(({ id, startTime }) => ({
			// A drag puts an element on the frame that is nearest to the cut: that can be a little before it.
			from: Math.min(startTime, roundFrameTicks({ ticks: startTime, fps })),
			by: (newStarts.get(id) ?? startTime) - startTime,
		}))
		.sort((a, b) => a.from - b.from);
	const move = <TTrack extends TimelineTrack>(track: TTrack): TTrack => ({
		...track,
		elements: track.elements.map((element) => {
			const by = row.filter(({ from }) => from <= element.startTime).at(-1)?.by ?? 0;
			return by === 0 ? element : { ...element, startTime: mediaTime({ ticks: Math.max(0, element.startTime + by) }) };
		}),
	});
	return { main, overlay: tracks.overlay.map(move), audio: tracks.audio.map(move) };
}
