import type { FrameRate } from "opencut-wasm";
import { clampAnimationsToDuration, splitAnimationsAtTime } from "@/animation";
import { COVER_SLACK_TICKS } from "@/timeline/transitions";
import { type CaptionElement, isRetimableElement, type SceneTracks, type TimelineElement, type TimelineTrack, type VideoTrack } from "@/timeline";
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
	/** The new times of the words of a caption that goes over the cut at the trimmed beginning of a clip. */
	wordTime?: (time: number) => number;
	/** The words of a caption get faster or slower with their clip. */
	scaled?: boolean;
	/** It lies fully on this clip, and the clip lost its end. `cutOff`: it lies on the part that went away. */
	on?: { start: number; length: number; cutOff: boolean };
	/** Its clip got shorter or went away, so it ends before the next one in its track, which stays on its own clip. */
	gives?: boolean;
	/** A caption that goes with a voice beside the row and not with its clip: the new end of this voice. */
	withVoice?: number;
}

/** Less than this is too short to see or hear, so then all on the clip get shorter. */
const MIN_ROOM_TICKS = TICKS_PER_SECOND / 2;

/**
 * The scene with a new main row. Each text, caption, sound and layer moves together with the clip on which it starts and
 * keeps its distance to the start of this clip. So what starts on a clip that stays also stays. What lies over the whole
 * video stays over the whole video.
 * - Speed: what starts on the clip stays on the same picture, and a text or caption gets shorter or longer with the clip.
 * - Delete: what lies fully on the clip goes with it. What ends after it moves to the cut and stays on the same picture, as
 *   at a trim at the beginning.
 * - Trim at the end: what lies on the part that went away moves to the end of what is left, behind what was there.
 * - Trim at the beginning: what starts on the clip stays on the same picture. What lies fully on the part that went away goes
 *   with it. What ends after it loses its own beginning, but a song from the first picture on keeps it.
 * - New order: a text ends where the clips below it no longer follow each other. A sound runs up to the next one.
 * A text or caption over a cut ends with its picture when that comes earlier, so it does not push what comes after it. A
 * sound or a film keeps its own length, but nothing that ended with the row goes over its new end.
 * When a hole in the row closes, an element moves to the left only up to the end of the one before it in its track.
 */
export function moveWithMainTrack({
	tracks,
	main,
	fps,
	trimmedStart,
}: {
	tracks: SceneTracks;
	main: VideoTrack;
	fps: FrameRate;
	/** The clip that got a new beginning by a trim. */
	trimmedStart?: string;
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
		// How much of the beginning the trim cut away: all of a deleted clip. Less than 0: the person pulled it out again.
		const head = !next || clip.id === trimmedStart ? clip.duration - (next?.duration ?? 0) : 0;
		return { clip, next, index, speed, head, start: place?.startTime ?? newEnd, length: next?.duration ?? 0 };
	});
	const trimmed = row.find(({ next, head }) => next && head !== 0);
	const isCut = row.some(({ head }) => head !== 0);
	type Clip = (typeof row)[number];
	const sameLength = ({ clip, length }: Clip) => length === clip.duration;
	const clipAt = (time: number) => row.filter(({ clip }) => clip.startTime - halfFrame < time).at(-1);

	/** The new time of a time of the old row that belongs to this clip. */
	const timeOn = ({ clip, start, length, speed, head }: Clip, { time }: { time: number }) => {
		const onClip = between({ time: time - clip.startTime, max: clip.duration });
		const moved = speed === null ? between({ time: onClip - head, max: length }) : roundMediaTime({ time: onClip * speed });
		return start + moved + (time - clip.startTime - onClip);
	};
	/** What covers a clip also covers it when the clip gets longer. Captions, sounds and films stay as long as they are. */
	const covers = ({ element, clip }: { element: TimelineElement; clip: RowClip }) => {
		// Two texts on a clip of one frame: each is half a frame long, so none of them covers it.
		const slack = trimmed ? Math.min(halfFrame, clip.duration / 4) : halfFrame;
		return element.type !== "caption" && !isRetimableElement(element) && element.startTime <= clip.startTime + slack && endOf(element) >= endOf(clip) - slack;
	};
	/** Where a text ends that goes from `first` to `last`. */
	const endFrom = ({ element, first, last }: { element: TimelineElement; first: Clip; last: Clip }) => {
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
		const grows = covers({ element, clip: last.clip }) && last.speed === null && last.next;
		return grows ? last.start + last.length + end - endOf(last.clip) : timeOn(last, { time: end });
	};

	/** The sounds beside the row from which the words of this caption can come: not a short sound below its first word. */
	const soundsOf = ({ caption, sounds }: { caption: TimelineElement; sounds: Iterable<TimelineElement> }) => {
		const clip = clipAt(caption.startTime)?.clip;
		// A clip has no words of its own behind the film.
		if (caption.type !== "caption" || !clip || (!isSilent(clip) && caption.startTime < oldEnd - halfFrame)) return [];
		const heard = (sound: TimelineElement) => Math.min(endOf(caption), endOf(sound)) - Math.max(caption.startTime, sound.startTime);
		return [...sounds].filter((sound) => heard(sound) * 2 >= caption.duration).sort((a, b) => heard(b) - heard(a) || a.duration - b.duration);
	};

	const place = ({ element, sounds, voices }: { element: TimelineElement; sounds: Map<TimelineElement, TimelineElement | undefined>; voices: Set<TimelineElement> }): Placed | null => {
		const { startTime, duration } = element;
		const end = endOf(element);
		const first = clipAt(startTime);
		if (!first) return { element, start: startTime, length: duration };
		const isCaption = element.type === "caption";
		// The words come from a voice beside the row, so the caption goes with the voice: not with its clip, and not with the
		// music, which is longer than the voice.
		const heardIn = soundsOf({ caption: element, sounds: sounds.keys() });
		const sound = heardIn.find((candidate) => voices.has(candidate)) ?? heardIn[0];
		if (sound) {
			const moved = sounds.get(sound);
			if (!moved) return null;
			// What the cut took away from the beginning of the voice is gone from the caption too.
			const lost = (moved.trimStart - sound.trimStart) / rateOf(sound);
			const said = startTime + moved.startTime - sound.startTime - lost;
			const start = isCut && lost > 0 ? Math.max(said, moved.startTime) : said;
			const length = Math.min(said + duration, endOf(moved) + Math.max(0, end - endOf(sound))) - start;
			return length > 0 ? { element, start, length, front: start - said, gives: true, withVoice: endOf(moved) } : null;
		}
		// At a cut a caption stays with its words, also when it is the only one or lies behind the film.
		if (!added && !(isCut && isCaption)) {
			if (startTime <= halfFrame && Math.abs(end - oldEnd) <= COVER_SLACK_TICKS) {
				return { element, start: startTime, length: newEnd ? duration + newEnd - oldEnd : duration };
			}
			if (startTime >= oldEnd - halfFrame) return { element, start: startTime + newEnd - oldEnd, length: duration };
		}
		const endClip = clipAt(end) ?? first;
		// What ends on a cut ends with the clip before the cut.
		const before = row[endClip.index - 1];
		const last = before && endClip !== first && end <= endClip.clip.startTime + halfFrame && endClip.clip.startTime <= endOf(before.clip) + halfFrame ? before : endClip;
		const inside = end <= endOf(last.clip) + halfFrame;
		if (inside && row.slice(first.index, last.index + 1).every(({ next }) => !next)) return null;
		if (last === first && first.head > 0 && end <= first.clip.startTime + first.head + halfFrame) return null;

		// Music that goes on behind the film lies over the whole film too.
		const isLonger = !isCaption && startTime <= halfFrame && end > oldEnd;
		// A song from the first picture on keeps its beginning. A sound that ends with the clip is the sound of the clip, and one
		// without its own beginning lost it at an earlier trim: both belong to the picture.
		const clipEnd = endOf(first.clip);
		const isSong = element.type === "audio" && startTime <= halfFrame && (end > clipEnd + halfFrame || (!element.trimStart && end < clipEnd - halfFrame));
		const head = isLonger || isSong || (first.head < 0 && covers({ element, clip: first.clip })) ? 0 : first.head;
		// What starts on a deleted clip begins with the next clip that stays.
		const headEnd = first.next ? first.clip.startTime + head : (row.slice(first.index).find(({ next }) => next)?.clip.startTime ?? oldEnd);
		const lost = head > 0 ? Math.max(0, headEnd - startTime) : 0;
		if (lost >= duration) return null;
		const start = lost ? first.start : timeOn({ ...first, head }, { time: startTime });
		const shorter = first.next && first.speed === null && !first.head && first.length < first.clip.duration;
		const cutOff = first.speed === null && start >= first.start + first.length;
		const on = shorter && inside && last === first ? { start: first.start, length: first.length, cutOff } : undefined;
		const cuts = row.slice(first.index + 1).filter(({ clip, head }) => head !== 0 && end > clip.startTime + halfFrame);
		const gives = (first.speed === null && first.length < first.clip.duration) || cuts.some(({ head }) => head > 0);
		if (isRetimableElement(element) || (on?.cutOff && !isCaption)) return { element, start, length: duration - lost, front: lost, on, gives };
		const change = endFrom({ element, first, last }) - start - duration;
		// On a silent clip the words come from a voice beside the row, and that does not move with the picture.
		const isVoiceOver = isCaption && cuts.some(({ clip }) => isSilent(clip));
		const mayGrow = !newOrder && !isVoiceOver && (cuts.length > 0 || !(sameLength(first) && sameLength(last)));
		const length = duration + (mayGrow ? change : Math.min(0, change));
		if (length <= 0) return null;
		const from = startTime + lost;
		const wordTime = isCaption && cuts.length && !isVoiceOver ? (time: number) => (time <= from ? time : from + timeOn(clipAt(time) ?? first, { time }) - start) : undefined;
		const words = cutOff && first.next ? endOf(first.clip) - startTime : lost;
		return { element, start, length, front: isCaption ? words : lost, wordTime, scaled: first.speed !== null || last.speed !== null, on, gives };
	};

	const move = <TTrack extends TimelineTrack>(track: TTrack, sounds = new Map<TimelineElement, TimelineElement | undefined>()): TTrack => {
		const elements = inOrder<TimelineElement>(track.elements);
		// Music ends with the film. So the sound of a caption that goes on behind the film is the voice, also for the captions before.
		const voices = new Set(elements.filter((caption) => endOf(caption) > oldEnd + halfFrame).flatMap((caption) => soundsOf({ caption, sounds: sounds.keys() }).slice(0, 1)));
		let placed = elements.flatMap((element) => place({ element, sounds, voices }) ?? []);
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
			// A voice that goes on behind the film keeps its captions.
			if (!endsWithRow(item) || (item.withVoice && item.withVoice > newEnd + halfFrame)) continue;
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
function withTimes({ element: old, start, length, front = 0, wordTime, scaled }: Placed): TimelineElement {
	const element = wordTime && old.type === "caption" ? { ...old, words: wordsAt({ caption: old, wordTime }) } : old;
	const startTime = mediaTime({ ticks: Math.round(start) });
	const duration = mediaTime({ ticks: Math.max(1, Math.round(length)) });
	if (duration === element.duration) return startTime === element.startTime ? element : { ...element, startTime };
	// What lost its beginning goes on at the same place of its keyframes and of its file.
	const rest = front > 0 ? splitAnimationsAtTime({ animations: element.animations, splitTime: mediaTime({ ticks: Math.round(front) }) }).rightAnimations : element.animations;
	const animations = clampAnimationsToDuration({ animations: rest, duration });
	const cut = { ...element, startTime, duration, animations };
	if (isRetimableElement(cut)) {
		// A sound cannot get longer than its file.
		const fileFront = Math.round(front * rateOf(element));
		const trimStart = mediaTime({ ticks: element.trimStart + fileFront });
		const trimEnd = element.trimEnd + (element.duration - duration) * rateOf(element) - fileFront;
		if (trimEnd >= 0 || front > 0) return { ...cut, trimStart, trimEnd: roundMediaTime({ time: Math.max(0, trimEnd) }) };
		return { ...cut, trimEnd: ZERO_MEDIA_TIME, duration: roundMediaTime({ time: element.duration + element.trimEnd / rateOf(element) }) };
	}
	if (cut.type !== "caption") return cut;
	if (!scaled) {
		const trimStart = mediaTime({ ticks: element.trimStart + Math.round(front) });
		const trimEnd = wordTime ? element.trimEnd : mediaTime({ ticks: Math.max(0, element.trimEnd + element.duration - duration - Math.round(front)) });
		return { ...cut, trimStart, trimEnd };
	}
	const scale = (time: MediaTime) => roundMediaTime({ time: time * (duration / element.duration) });
	return {
		...cut,
		trimStart: scale(element.trimStart),
		trimEnd: scale(element.trimEnd),
		words: cut.words.map((word) => ({ ...word, startTime: scale(word.startTime), endTime: scale(word.endTime) })),
	};
}

/** The words of a caption over the cut: each word stays with its clip, and the words of the part that went away go. */
function wordsAt({ caption, wordTime }: { caption: CaptionElement; wordTime: (time: number) => number }) {
	const offset = caption.startTime - caption.trimStart;
	const at = (time: number) => Math.round(wordTime(time + offset)) - offset;
	return caption.words.flatMap((word) => {
		const startTime = at(word.startTime);
		const endTime = Math.min(startTime + word.endTime - word.startTime, at(word.endTime));
		if (endTime <= startTime && word.endTime > word.startTime) return [];
		return { ...word, startTime: mediaTime({ ticks: startTime }), endTime: mediaTime({ ticks: endTime }) };
	});
}
