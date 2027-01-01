import type { FrameRate } from "opencut-wasm";
import { clampAnimationsToDuration } from "@/animation";
import { COVER_SLACK_TICKS } from "@/timeline/transitions";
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

type RowClip = VideoTrack["elements"][number];

const inOrder = <T extends { startTime: MediaTime }>(elements: readonly T[]) => [...elements].sort((a, b) => a.startTime - b.startTime);
const endOf = ({ startTime, duration }: { startTime: MediaTime; duration: MediaTime }) => startTime + duration;
const rowEnd = (row: readonly RowClip[]) => Math.max(0, ...row.map(endOf));
const rateOf = (element: TimelineElement) => (isRetimableElement(element) ? (element.retime?.rate ?? 1) : 1);
const between = ({ time, max }: { time: number; max: number }) => Math.min(Math.max(0, time), max);

/** What is beside the row, with its new start and length. `front`: how much of its beginning was cut away. */
interface Placed {
	element: TimelineElement;
	start: number;
	length: number;
	front?: number;
	/** The words of a caption get faster or slower with their clip. */
	scaled?: boolean;
	/** It lies fully on this clip, and the clip lost its end. `cutOff`: it lies on the part that went away. */
	on?: { start: number; length: number; cutOff: boolean };
	/** Its clip got shorter or went away, so it ends before the next one in its track, which stays on its own clip. */
	gives?: boolean;
	/** A caption that goes with a voice beside the row and not with its clip. */
	withVoice?: boolean;
}

/** Less than this is too short to see or hear, so then all on the clip get shorter. */
const MIN_ROOM_TICKS = TICKS_PER_SECOND / 2;

/**
 * The scene with a new main row. Each text, caption, sound and layer moves together with the clip on which it starts and
 * keeps its distance to the start of this clip. So what starts on a clip that stays also stays. What lies over the whole
 * video stays over the whole video.
 * - Speed: what starts on the clip stays on the same picture, and a text or caption gets shorter or longer with the clip.
 * - Delete: what lies fully on the clip goes with it. What goes over its end moves to the cut.
 * - Trim: what lies on the part that went away moves to the end of what is left, behind what was there. Captions stay with the
 *   words of the clip, so the captions of the words that went away go too.
 * - New order: a text ends where the clips below it no longer follow each other. A sound runs up to the next one.
 * A text or caption over a cut ends with its picture when that comes earlier, so it does not push what comes after it. A
 * sound or a film keeps its own length, but nothing that ended with the row goes over its new end.
 * When a hole in the row closes, an element moves to the left only up to the end of the one before it in its track.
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
	const oldRow = inOrder(tracks.main.elements);
	const newRow = inOrder(main.elements);
	const [oldEnd, newEnd] = [rowEnd(oldRow), rowEnd(newRow)];
	const oldIds = new Set(oldRow.map((clip) => clip.id));
	const added = newRow.some((clip) => !oldIds.has(clip.id));
	const stayed = oldRow.filter((clip) => newClips.has(clip.id));
	const newOrder = newRow.filter((clip) => oldIds.has(clip.id)).some((clip, index) => clip.id !== stayed[index].id);
	const row = oldRow.map((clip, index) => {
		const next = newClips.get(clip.id);
		// A deleted clip leaves its place to the one after it.
		const place = next ?? oldRow.slice(index).flatMap(({ id }) => newClips.get(id) ?? [])[0];
		const speed = next && rateOf(next) !== rateOf(clip) ? next.duration / clip.duration : null;
		return { clip, next, index, speed, start: place?.startTime ?? newEnd, length: next?.duration ?? 0 };
	});
	type Clip = (typeof row)[number];
	const sameLength = ({ clip, length }: Clip) => length === clip.duration;
	const clipAt = (time: number) => row.filter(({ clip }) => clip.startTime - halfFrame < time).at(-1);

	/** How much of the beginning of a talking clip went away: its captions come earlier by this time. */
	const headOf = ({ clip, next }: Clip) => (next?.type === "video" ? (next.trimStart - clip.trimStart) / rateOf(clip) : 0);
	/** The new time of a time of the old row that belongs to this clip. */
	const timeOn = ({ clip, start, length, speed }: Clip, { time, head = 0 }: { time: number; head?: number }) => {
		const onClip = between({ time: time - clip.startTime, max: clip.duration });
		const moved = speed === null ? between({ time: onClip - head, max: length }) : roundMediaTime({ time: onClip * speed });
		return start + moved + (time - clip.startTime - onClip);
	};
	/** Where a text ends that goes from `first` to `last`. */
	const endFrom = ({ element, first, last, head }: { element: TimelineElement; first: Clip; last: Clip; head: number }) => {
		const end = endOf(element);
		if (newOrder) {
			let here = first;
			for (const { id } of newRow.slice(newRow.findIndex((clip) => clip.id === first.clip.id) + 1)) {
				const follows = row.slice(first.index, last.index + 1).find(({ clip }) => clip.id === id);
				if (!follows || here === last) break;
				here = follows;
			}
			return here === last ? timeOn(last, { time: end }) : here.start + here.length;
		}
		// What covers a clip up to its end also covers it when the clip gets longer.
		const covers = element.type !== "caption" && element.startTime <= last.clip.startTime + halfFrame && end >= endOf(last.clip) - halfFrame;
		return covers && last.speed === null && last.next ? last.start + last.length + end - endOf(last.clip) : timeOn(last, { time: end, head });
	};

	const place = ({ element, sounds }: { element: TimelineElement; sounds: Map<TimelineElement, TimelineElement | undefined> }): Placed | null => {
		const { startTime, duration } = element;
		const end = endOf(element);
		const first = clipAt(startTime);
		if (!first) return { element, start: startTime, length: duration };
		if (!added) {
			if (startTime <= halfFrame && Math.abs(end - oldEnd) <= COVER_SLACK_TICKS) {
				return { element, start: startTime, length: newEnd ? duration + newEnd - oldEnd : duration };
			}
			if (startTime >= oldEnd - halfFrame) return { element, start: startTime + newEnd - oldEnd, length: duration };
		}
		const isCaption = element.type === "caption";
		if (isCaption && isSilent(first.clip)) {
			// The words come from a voice beside the row, so the caption goes with the voice: not with a short sound below its first
			// word, and not with the music, which is longer than the voice.
			const heard = (sound: TimelineElement) => Math.min(end, endOf(sound)) - Math.max(startTime, sound.startTime);
			const [sound] = [...sounds.keys()].filter((sound) => heard(sound) * 2 >= duration).sort((a, b) => heard(b) - heard(a) || a.duration - b.duration);
			if (sound) {
				const moved = sounds.get(sound);
				const start = startTime + (moved?.startTime ?? 0) - sound.startTime;
				const length = moved ? Math.min(duration, endOf(moved) + Math.max(0, end - endOf(sound)) - start) : 0;
				return length > 0 ? { element, start, length, gives: true, withVoice: true } : null;
			}
		}
		const endClip = clipAt(end) ?? first;
		// What ends on a cut ends with the clip before the cut.
		const before = row[endClip.index - 1];
		const last = before && endClip !== first && end <= endClip.clip.startTime + halfFrame && endClip.clip.startTime <= endOf(before.clip) + halfFrame ? before : endClip;
		const inside = end <= endOf(last.clip) + halfFrame;
		if (inside && row.slice(first.index, last.index + 1).every(({ next }) => !next)) return null;

		const head = isCaption ? headOf(first) : 0;
		const start = timeOn(first, { time: startTime, head });
		const shorter = first.next && first.speed === null && first.length < first.clip.duration;
		const cutOff = first.speed === null && start >= first.start + first.length;
		const on = shorter && inside && last === first ? { start: first.start, length: first.length, cutOff } : undefined;
		const gives = first.speed === null && first.length < first.clip.duration;
		if (isRetimableElement(element) || (on?.cutOff && !isCaption)) return { element, start, length: duration, on, gives };
		const change = endFrom({ element, first, last, head: last === first ? head : 0 }) - start - duration;
		const mayGrow = !newOrder && !(sameLength(first) && sameLength(last));
		const length = duration + (mayGrow ? change : Math.min(0, change));
		if (length <= 0) return null;
		const front = cutOff ? endOf(first.clip) - startTime : Math.max(0, head - (startTime - first.clip.startTime));
		return { element, start, length, front, scaled: first.speed !== null || last.speed !== null, on, gives };
	};

	const move = <TTrack extends TimelineTrack>(track: TTrack, sounds = new Map<TimelineElement, TimelineElement | undefined>()): TTrack => {
		let placed = inOrder<TimelineElement>(track.elements).flatMap((element) => place({ element, sounds }) ?? []);
		// A caption of a voice gives its place to the words of a clip, or it pushes all later captions away from their words.
		const withVoice = placed.some((item) => item.withVoice);
		const isTaken = ({ start }: Placed) => placed.some((other) => !other.withVoice && other.start <= start && start < other.start + other.length);
		if (withVoice) placed = placed.filter((item) => !item.withVoice || !isTaken(item)).sort((a, b) => a.start - b.start);
		// What lay on the end that a clip lost goes to its new end, one before the other, and gets shorter when the room behind
		// what was there is too small. Without any room all get shorter. One sound alone can go on below the next clip.
		for (const { start, length } of row) {
			const items = placed.filter(({ on }) => on?.start === start);
			const lost = items.filter(({ on }) => on?.cutOff);
			if (!lost.length || (items.length < 2 && isRetimableElement(lost[0].element))) continue;
			const sum = (list: Placed[]) => list.reduce((all, item) => all + item.length, 0);
			const before = placed[placed.indexOf(lost[0]) - 1];
			const space = start + length - Math.max(start, before ? before.start + before.length : 0);
			if (space >= Math.min(sum(lost), lost.length * MIN_ROOM_TICKS)) {
				const part = Math.min(1, space / sum(lost));
				for (const item of lost) item.length = Math.max(1, Math.floor(item.length * part));
				continue;
			}
			const total = () => sum(items);
			if (items.length > 1 && total() <= length) continue;
			for (const item of items) item.length = Math.min(item.length, item.on?.cutOff ? length : start + length - item.start);
			const part = Math.min(1, length / total());
			for (const item of items) item.length = Math.max(1, Math.floor(item.length * part));
		}
		let room = { clip: -1, until: 0 };
		for (const item of [...placed].reverse()) {
			if (!item.on) continue;
			const end = item.on.start + item.on.length;
			if (room.clip !== item.on.start) room = { clip: item.on.start, until: end };
			const isOver = item.start + item.length > room.until;
			if (isOver && (item.on.cutOff || room.until < end)) item.start = Math.max(item.on.start, room.until - item.length);
			room.until = item.start;
		}
		if (newOrder) placed.sort((a, b) => a.start - b.start);
		// What ended with the row or before it does not go over the new end of the row.
		const endsWithRow = ({ element }: Placed) => element.startTime < oldEnd && endOf(element) <= oldEnd + COVER_SLACK_TICKS;
		let last = { end: 0, by: 0, newEnd: 0 };
		for (const [index, item] of placed.entries()) {
			const { startTime } = item.element;
			const end = endOf(item.element);
			const following = placed[index + 1];
			if ((newOrder || following?.on || item.gives) && following?.start > item.start) item.length = Math.min(item.length, following.start - item.start);
			if (newOrder) item.start = Math.max(last.newEnd, endsWithRow(item) ? Math.min(item.start, newEnd - item.length) : item.start);
			else item.start = Math.max(item.start, startTime + last.by - Math.max(0, startTime - last.end), 0);
			last = { end, by: item.start + item.length - end, newEnd: item.start + item.length };
		}
		let until = newEnd;
		for (const item of [...placed].reverse()) {
			if (!newEnd || (newEnd === oldEnd && !newOrder)) break;
			if (!endsWithRow(item)) continue;
			const limit = until + (until === newEnd ? Math.max(0, endOf(item.element) - oldEnd) : 0);
			if (item.start + item.length > limit) {
				if (limit - item.start < 2 * halfFrame) item.start = Math.max(0, limit - item.length);
				item.length = Math.max(1, Math.min(item.length, limit - item.start));
			}
			until = Math.min(until, item.start);
		}
		const moved = new Map(placed.map((item) => [item.element.id, withTimes(item)]));
		if (track.elements.every((element) => moved.get(element.id) === element)) return track;
		return { ...track, elements: newOrder || withVoice ? placed.map(({ element }) => moved.get(element.id)) : track.elements.flatMap((element) => moved.get(element.id) ?? []) };
	};
	const audio = tracks.audio.map((track) => move(track));
	const sounds = new Map(
		tracks.audio.flatMap((track, index) =>
			track.muted ? [] : track.elements.filter((sound) => sound.params.muted !== true).map((sound) => [sound, audio[index].elements.find(({ id }) => id === sound.id)] as const),
		),
	);
	return { main, overlay: tracks.overlay.map((track) => move(track, sounds)), audio };
}

/** A photo, or a film without its sound. */
function isSilent(clip: RowClip): boolean {
	return clip.type !== "video" || clip.params.muted === true || clip.isSourceAudioEnabled === false;
}

/** The element at its new start and with its new length. The words of a caption keep their place in it. */
function withTimes({ element, start, length, front = 0, scaled }: Placed): TimelineElement {
	const startTime = mediaTime({ ticks: Math.round(start) });
	const duration = mediaTime({ ticks: Math.max(1, Math.round(length)) });
	if (duration === element.duration) return startTime === element.startTime ? element : { ...element, startTime };
	const animations = clampAnimationsToDuration({ animations: element.animations, duration });
	const cut = { ...element, startTime, duration, animations };
	if (isRetimableElement(cut)) {
		// A sound cannot get longer than its file.
		const trimEnd = element.trimEnd + (element.duration - duration) * rateOf(element);
		if (trimEnd >= 0) return { ...cut, trimEnd: roundMediaTime({ time: trimEnd }) };
		return { ...cut, trimEnd: ZERO_MEDIA_TIME, duration: roundMediaTime({ time: element.duration + element.trimEnd / rateOf(element) }) };
	}
	if (cut.type !== "caption") return cut;
	if (!scaled) {
		const trimStart = mediaTime({ ticks: element.trimStart + Math.round(front) });
		return { ...cut, trimStart, trimEnd: mediaTime({ ticks: Math.max(0, element.trimEnd + element.duration - duration - Math.round(front)) }) };
	}
	const scale = (time: MediaTime) => roundMediaTime({ time: time * (duration / element.duration) });
	return {
		...cut,
		trimStart: scale(element.trimStart),
		trimEnd: scale(element.trimEnd),
		words: cut.words.map((word) => ({ ...word, startTime: scale(word.startTime), endTime: scale(word.endTime) })),
	};
}
