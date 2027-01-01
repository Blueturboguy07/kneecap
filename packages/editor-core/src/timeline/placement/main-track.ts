import type { FrameRate } from "opencut-wasm";
import { clampAnimationsToDuration } from "@/animation";
import { isRetimableElement, type SceneTracks, type TimelineElement, type TimelineTrack, type VideoTrack } from "@/timeline";
import { addMediaTime, type MediaTime, mediaTime, roundMediaTime, TICKS_PER_SECOND, ZERO_MEDIA_TIME } from "@/wasm";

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
 * what starts on a clip that stays also stays, when it is longer than that clip too (a song below the whole film). When a
 * hole in the row closes, an element moves to the left only up to the end of the one before it in its track. When a clip
 * gets another length (Speed), what starts on it stays on the same picture, and a text or caption ends on the same picture:
 * it gets shorter or longer with the clip. A text or caption over a cut ends with its picture too when that comes earlier,
 * so it does not push what comes after it. A sound or a film keeps its own length.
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
	const newClips = new Map(main.elements.map((clip) => [clip.id, clip]));
	// A drag puts an element on the frame that is nearest to the cut: that can be up to half a frame before it.
	const halfFrame = (TICKS_PER_SECOND * fps.denominator) / fps.numerator / 2;
	const row = tracks.main.elements
		.map((clip) => {
			const { startTime, duration } = newClips.get(clip.id) ?? clip;
			/** How far a time of the row moves when it belongs to this clip. */
			const by = (time: number) => {
				const onClip = Math.min(Math.max(0, time - clip.startTime), clip.duration);
				return startTime - clip.startTime + roundMediaTime({ time: onClip * (duration / clip.duration - 1) });
			};
			return { from: clip.startTime - halfFrame, by, sameLength: duration === clip.duration };
		})
		.sort((a, b) => a.from - b.from);
	const clipAt = (time: number) => row.filter(({ from }) => from < time).at(-1);
	const move = <TTrack extends TimelineTrack>(track: TTrack): TTrack => {
		const moved = new Map<string, TimelineElement>();
		let last = { end: 0, by: 0 };
		for (const element of [...track.elements].sort((a, b) => a.startTime - b.startTime)) {
			const { startTime, duration } = element;
			const end = startTime + duration;
			const [first, final] = [clipAt(startTime), clipAt(end)];
			const withClip = first?.by(startTime) ?? 0;
			const by = Math.max(withClip, last.by - Math.max(0, startTime - last.end), -startTime);
			const withPicture = isRetimableElement(element) ? 0 : (final?.by(end) ?? 0) - withClip;
			const longer = first?.sameLength && final?.sameLength ? Math.min(0, withPicture) : withPicture;
			if (by || longer) moved.set(element.id, withTimes({ element, startTime: startTime + by, duration: Math.max(1, duration + longer) }));
			last = { end, by: by + longer };
		}
		return { ...track, elements: track.elements.map((element) => moved.get(element.id) ?? element) };
	};
	return { main, overlay: tracks.overlay.map(move), audio: tracks.audio.map(move) };
}

/** The element at a new start and with a new length. The words of a caption keep their place in it. */
function withTimes({ element, ...times }: { element: TimelineElement; startTime: number; duration: number }): TimelineElement {
	const startTime = mediaTime({ ticks: times.startTime });
	if (times.duration === element.duration) return { ...element, startTime };
	const duration = mediaTime({ ticks: times.duration });
	const animations = clampAnimationsToDuration({ animations: element.animations, duration });
	if (element.type !== "caption") return { ...element, startTime, duration, animations };
	const scale = (time: MediaTime) => roundMediaTime({ time: time * (duration / element.duration) });
	return {
		...element,
		startTime,
		duration,
		animations,
		trimStart: scale(element.trimStart),
		trimEnd: scale(element.trimEnd),
		words: element.words.map((word) => ({ ...word, startTime: scale(word.startTime), endTime: scale(word.endTime) })),
	};
}
