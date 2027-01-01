/**
 * M8 panel <-> engine bridge. Every function here wraps a REAL
 * `@kneecap/editor-core` command and is called directly by panel
 * components (components/panels/*) — no mock layer, no local-only state
 * standing in for engine state. Each function returns nothing; callers
 * re-read state through `useEditor()` selectors (see use-selection.ts),
 * which is how the whole engine's React bridge is designed to be consumed
 * (see `@kneecap/editor-core/react`'s own header comment).
 */
import type { EditorCore, MediaAsset, MediaType, TCanvasSize } from "@kneecap/editor-core";
import type { CaptionWord, ElementRef, RetimeConfig, SceneTracks, TimelineElement } from "@kneecap/editor-core/timeline";
import type { ParamValues } from "@kneecap/editor-core/params";
import {
	DuplicateElementsCommand,
	SplitElementsCommand,
	UpdateElementsCommand,
	InsertElementCommand,
	AddClipEffectCommand,
	UpdateClipEffectParamsCommand,
	RemoveClipEffectCommand,
	ToggleClipEffectCommand,
	UpdateProjectSettingsCommand,
	TransitionsSnapshotCommand,
	TracksSnapshotCommand,
	BatchCommand,
	type Command,
} from "@kneecap/editor-core/commands";
import { FONT_SIZE_SCALE_REFERENCE } from "@kneecap/editor-core/text/typography";
import {
	buildTextElement,
	buildStickerElement,
	buildGraphicElement,
	findTrackInSceneTracks,
	calculateTotalDuration,
	isVisualElement,
	computeGroupResize,
	moveTransition,
	moveWithMainTrack,
	type GroupResizeMember,
} from "@kneecap/editor-core/timeline";
import {
	addMediaTime,
	subMediaTime,
	maxMediaTime,
	mediaTime,
	mediaTimeToSeconds,
	roundFrameTicks,
} from "@kneecap/editor-core/wasm";
import { splitAnimationsAtTime } from "@kneecap/editor-core/animation";
import { registerDefaultGraphics } from "@kneecap/editor-core/graphics";
import { buildElementFromMedia } from "@kneecap/editor-core/timeline";
import { rewriteCaptionWords } from "./caption-text";
import { newStickerScale, stickerSourceSize } from "./preview-geometry";
import {
	adjacentClipKeyframeTime,
	applyClipKeyframeEasing,
	buildClipKeyframeRemovals,
	buildClipKeyframeUpserts,
	clipLocalTime,
	findClipKeyframeAtTime,
	frameTicksFor,
	getClipKeyframeTimes,
	hasClipKeyframes,
	isClipKeyframePath,
	segmentKeyframeTimeAt,
	snapLocalTimeToFrame,
	type ClipKeyframeEasing,
} from "./keyframes";
import { getNativeBridge } from "@kneecap/native-bridge";
import {
	addLoadedMedia,
	loadMediaFromNative,
	type LoadedMedia,
	mediaTimeFromSeconds,
	resolveNativeMediaRawPath,
	TICKS_PER_SECOND,
	ZERO_MEDIA_TIME,
	type MediaTime,
	type NativeImportProgress,
	type NativeMediaSource,
} from "@kneecap/editor-core";
import type { EdlAssetResolver } from "@kneecap/editor-core/edl";
import {
	DEFAULT_DEAD_SPACE_OPTIONS,
	detectDeadSpace,
	type DeadSpaceOptions,
	type DeadSpaceRefusal,
	type FrameFeatures,
} from "@kneecap/editor-core/media/dead-space";
import { getSourceDeadSpaceFeatures } from "@kneecap/editor-core/media/dead-space-analysis";
import {
	applyDeadSpaceCutToTracks,
	planDeadSpaceCut,
} from "@kneecap/editor-core/timeline/dead-space-cut";
import { applyElementUpdate } from "@kneecap/editor-core/timeline/update-pipeline";
import { getSourceSpanAtClipTime } from "@kneecap/editor-core/retime";

/**
 * The EDL asset resolver for native exports (2026-08-20, fixes the on-device
 * "asset could not be resolved to a readable URL" failure): maps each
 * asset's persisted custody-relative paths back to RAW absolute sandbox
 * paths for the native exporter. Prefers the full-resolution ORIGINAL
 * (export quality never depends on the 540p preview proxy); falls back to
 * the proxy for assets imported before source-path persistence — degraded
 * output beats a failed export. Returns null (asset skipped/erred by
 * buildEdl) only when neither path is known.
 */
export function buildNativeEdlAssetResolver(): EdlAssetResolver {
	return ({ asset }) => {
		const source = asset.sourceNativeRelativePath
			? resolveNativeMediaRawPath(asset.sourceNativeRelativePath)
			: null;
		const proxy = asset.nativeRelativePath
			? resolveNativeMediaRawPath(asset.nativeRelativePath)
			: null;
		const sourceUri = source ?? proxy;
		if (!sourceUri) return null;
		return {
			sourceUri,
			proxyUri: proxy,
			// The proxy is baked upright; only the original needs its
			// display rotation applied at export time.
			rotationDegrees: source ? (asset.sourceRotationDegrees ?? 0) : 0,
		};
	};
}

export type NativeImportProgressHandler = (
	progress: NativeImportProgress,
) => void;
import type { FrameRate } from "opencut-wasm";

// --------------------------------- reads -----------------------------------

export function getElement({
	editor,
	ref,
}: {
	editor: EditorCore;
	ref: ElementRef;
}): TimelineElement | null {
	const tracks = editor.scenes.getActiveSceneOrNull()?.tracks;
	if (!tracks) return null;
	const track = findTrackInSceneTracks({ tracks, trackId: ref.trackId });
	return track?.elements.find((el) => el.id === ref.elementId) ?? null;
}

/** Nothing to see and nothing to hear: no clip, no sound, and only texts without words. */
export function isVideoEmpty({ main, overlay, audio }: SceneTracks): boolean {
	return [main, ...overlay, ...audio]
		.flatMap((track): TimelineElement[] => track.elements)
		.every((element) => element.type === "text" && !String(element.params.content ?? "").trim());
}

// -------------------------------- selection ---------------------------------

export function selectElement({ editor, ref }: { editor: EditorCore; ref: ElementRef | null }): void {
	editor.selection.setSelectedElements({ elements: ref ? [ref] : [] });
}

// ----------------------------- Edit panel (clip) ----------------------------

export function splitAtPlayhead({ editor, ref }: { editor: EditorCore; ref: ElementRef }): void {
	editor.command.execute({
		command: new SplitElementsCommand({
			elements: [ref],
			splitTime: editor.playback.getCurrentTime(),
		}),
	});
}

/** The clips of the main track one after the other from 0:00, in order of time. */
function rebutted<T extends { elements: TimelineElement[] }>(main: T): T {
	let cursor = ZERO_MEDIA_TIME;
	const elements = [...main.elements]
		.sort((a, b) => a.startTime - b.startTime)
		.map((el) => {
			const next = el.startTime === cursor ? el : { ...el, startTime: cursor };
			cursor = addMediaTime({ a: cursor, b: el.duration });
			return next;
		});
	return { ...main, elements };
}

/**
 * MAGNETIC delete (founder, 2026-08-22: "split a clip twice and cut the
 * middle clip — the 2 clips don't snap together"): the main track never
 * keeps a hole. One TracksSnapshotCommand does the removal AND re-butts
 * the main track, so undo restores both in a single step. The texts,
 * captions, sounds and layers go with the clips of the main track
 * (`moveWithMainTrack`); a deleted one of these leaves its place empty. The generic
 * DeleteElementsCommand stays gap-preserving for the desktop timeline.
 */
export function deleteSelected({ editor, refs }: { editor: EditorCore; refs: ElementRef[] }): void {
	const before = editor.scenes.getActiveScene().tracks;
	const strip = <T extends { id: string; elements: TimelineElement[] }>(track: T): T => ({
		...track,
		elements: track.elements.filter(
			(el) => !refs.some((r) => r.trackId === track.id && r.elementId === el.id),
		),
	});
	const { fps } = editor.project.getActive().settings;
	const after = moveWithMainTrack({
		tracks: { main: before.main, overlay: before.overlay.map(strip), audio: before.audio.map(strip) },
		main: rebutted(strip(before.main)),
		fps,
	});
	editor.command.execute({ command: new TracksSnapshotCommand({ before, after }) });
	editor.selection.setSelectedElements({ elements: [] });
}

export function duplicateSelected({ editor, refs }: { editor: EditorCore; refs: ElementRef[] }): void {
	editor.command.execute({ command: new DuplicateElementsCommand({ elements: refs }) });
}

/**
 * Timeline trim commit (the founder's "can't trim / can't extend back out
 * after split" fix): turns a finished handle drag into ONE undoable
 * UpdateElementsCommand through editor-core's `computeGroupResize` — the
 * same frame-snapped, source-extent-clamped math the desktop timeline uses
 * (trimStart/trimEnd move with the edge, so a split clip's cut-off material
 * can be pulled back out; extension stops at the real source extent).
 *
 * The MAIN track is magnetic: the trimmed clip's neighbors
 * never bound the drag — instead every element at-or-after the clip's end
 * RIPPLES by the applied delta so the track stays butted, and the texts,
 * captions, sounds and layers go with their clips (`moveWithMainTrack`). A
 * left-edge trim additionally pins the clip's startTime (the in-point
 * changes, the clip stays glued to its previous neighbor — magnetic-timeline
 * semantics, not the desktop's slide-the-start behavior), and what is on the
 * clip stays on the same picture, also its keyframes. Free-position
 * tracks keep their neighbor bounds and don't ripple.
 */
export function commitElementTrim({
	editor,
	trackId,
	elementId,
	edge,
	boundarySec,
}: {
	editor: EditorCore;
	trackId: string;
	elementId: string;
	edge: "start" | "end";
	boundarySec: number;
}): void {
	// A trim drag scrubs through the engine's preview overlay
	// (scrubElementTrim) — the commit replaces it with the real command.
	editor.timeline.discardPreview();
	const result = computeTrimPatches({ editor, trackId, elementId, edge, boundarySec });
	if (!result?.patch) return;
	if (result.after) {
		const before = editor.scenes.getActiveScene().tracks;
		// Without its empty tracks: the editor takes them away after each edit, and then it is no longer this scene.
		const hasElements = ({ elements }: { elements: unknown[] }) => elements.length > 0;
		const after = { ...result.after, overlay: result.after.overlay.filter(hasElements), audio: result.after.audio.filter(hasElements) };
		trimStarts.set(after, { elementId, edge, from: result.from });
		editor.command.execute({ command: new TracksSnapshotCommand({ before, after }) });
		return;
	}
	editor.command.execute({
		command: new UpdateElementsCommand({ updates: [{ trackId, elementId, patch: result.patch }] }),
	});
}

/**
 * Live trim scrub (round 27, founder: "the preview area should reflect
 * the frame that I'm trimming to"): every trim-preview tick pushes the
 * SAME result the commit would make into the engine's preview
 * (so the renderer composes the post-trim timeline — including the
 * main-track ripple, so nothing overlaps) and seeks to just inside the
 * dragged edge. The timeline STRIP keeps its own local preview; only the
 * renderer consumes the overlay (getRenderTracks).
 */
export function scrubElementTrim({
	editor,
	trackId,
	elementId,
	edge,
	boundarySec,
}: {
	editor: EditorCore;
	trackId: string;
	elementId: string;
	edge: "start" | "end";
	boundarySec: number;
}): void {
	const result = computeTrimPatches({ editor, trackId, elementId, edge, boundarySec });
	if (!result) return;
	if (result.after) {
		editor.timeline.previewScene({ tracks: result.after });
	} else if (result.patch) {
		editor.timeline.previewElements({ updates: [{ trackId, elementId, updates: result.patch }] });
	} else {
		editor.timeline.discardPreview();
	}
	seekToSeconds({ editor, seconds: result.seekSec });
}

/**
 * For the scene after a trim of a clip of the main track: the scene before the first trim of this edge. When the next drag
 * moves the same edge and nothing else changed (it is the same scene), the trim starts from there. So what went away or got
 * shorter in the first drag comes back with its picture in the second one.
 */
const trimStarts = new WeakMap<SceneTracks, { elementId: string; edge: "start" | "end"; from: SceneTracks }>();

function computeTrimPatches({
	editor,
	trackId,
	elementId,
	edge,
	boundarySec,
}: {
	editor: EditorCore;
	trackId: string;
	elementId: string;
	edge: "start" | "end";
	boundarySec: number;
}): {
	/** The new times of the clip; null when nothing changes. */
	patch: Partial<TimelineElement> | null;
	/** A clip of the main track: the whole scene after the trim. */
	after?: SceneTracks;
	/** The scene from which the trim starts (see `trimStarts`). */
	from: SceneTracks;
	/** Where the preview should sit to show the frame under the dragged
	 *  edge: one frame inside the (post-trim) clip. */
	seekSec: number;
} | null {
	const tracks = editor.scenes.getActiveScene().tracks;
	const track = findTrackInSceneTracks({ tracks, trackId });
	const element = track?.elements.find((el) => el.id === elementId);
	const fps = editor.project.getActive().settings.fps;
	if (!track || !element) return null;

	const isMainTrack = tracks.main.id === trackId;
	const earlier = trimStarts.get(tracks);
	const from = earlier?.elementId === elementId && earlier.edge === edge ? earlier.from : tracks;
	const side = edge === "start" ? ("left" as const) : ("right" as const);
	const originalEnd = addMediaTime({ a: element.startTime, b: element.duration });
	const boundary = mediaTimeFromSeconds({ seconds: boundarySec });
	const deltaTime =
		side === "left"
			? subMediaTime({ a: boundary, b: element.startTime })
			: subMediaTime({ a: boundary, b: originalEnd });

	let leftNeighborBound: MediaTime | null = null;
	let rightNeighborBound: MediaTime | null = null;
	if (isMainTrack && side === "left") {
		// Magnetic left-trim pins startTime, so the absolute-0 floor that a
		// null bound implies ("can't drag the start before time 0") does not
		// apply — extending the FIRST clip's in-point is legal and pushes
		// everything right. A far-left synthetic bound leaves the source
		// extent (or nothing, for unbounded elements) as the only clamp.
		leftNeighborBound = subMediaTime({
			a: element.startTime,
			b: mediaTime({ ticks: 2 ** 52 }),
		});
	}
	if (!isMainTrack) {
		for (const other of track.elements) {
			if (other.id === elementId) continue;
			const otherEnd = addMediaTime({ a: other.startTime, b: other.duration });
			if (otherEnd <= element.startTime) {
				leftNeighborBound =
					leftNeighborBound === null
						? otherEnd
						: maxMediaTime({ a: leftNeighborBound, b: otherEnd });
			}
			if (other.startTime >= originalEnd) {
				rightNeighborBound =
					rightNeighborBound === null || other.startTime < rightNeighborBound
						? other.startTime
						: rightNeighborBound;
			}
		}
	}

	const member: GroupResizeMember = {
		trackId,
		elementId,
		startTime: element.startTime,
		duration: element.duration,
		trimStart: element.trimStart,
		trimEnd: element.trimEnd,
		sourceDuration:
			element.type === "video" || element.type === "audio"
				? element.sourceDuration
				: undefined,
		retime: "retime" in element ? element.retime : undefined,
		leftNeighborBound,
		rightNeighborBound,
	};
	const { deltaTime: applied, updates } = computeGroupResize({
		members: [member],
		side,
		deltaTime,
		fps,
	});
	const frameSec = fps.denominator / fps.numerator;
	if (updates.length === 0 || applied === 0) {
		// No-op delta: still a valid scrub target — the frame just inside
		// the CURRENT edge.
		const startSec = mediaTimeToSeconds({ time: element.startTime });
		const endSec = mediaTimeToSeconds({ time: originalEnd });
		return {
			patch: null,
			from,
			seekSec:
				side === "right" ? Math.max(startSec, endSec - frameSec) : startSec,
		};
	}

	const isMainStart = isMainTrack && side === "left";
	const patched: Partial<TimelineElement> = isMainTrack ? { ...updates[0].patch, startTime: element.startTime } : updates[0].patch;
	const whole = from.main.elements.find((clip) => clip.id === elementId);
	if (isMainStart && whole?.animations) {
		const splitTime = subMediaTime({ a: whole.duration, b: patched.duration ?? element.duration });
		patched.animations = splitTime === 0 ? whole.animations : splitAnimationsAtTime({ animations: whole.animations, splitTime, shouldIncludeSplitBoundary: splitTime > 0 }).rightAnimations;
	}
	const after = isMainTrack
		? moveWithMainTrack({
				tracks: from,
				main: rebutted({
					...from.main,
					elements: from.main.elements.map((clip) => (clip.id === elementId ? applyElementUpdate({ element: clip, patch: patched, context: { tracks: from, trackId } }) : clip)),
				} as typeof from.main),
				fps,
				trimmedStart: isMainStart ? elementId : undefined,
			})
		: undefined;

	// Scrub target: one frame inside the post-trim clip at the dragged edge.
	const newStartSec = mediaTimeToSeconds({
		time: patched.startTime ?? element.startTime,
	});
	const newEndSec =
		newStartSec + mediaTimeToSeconds({ time: patched.duration ?? element.duration });
	const seekSec =
		side === "right"
			? Math.max(newStartSec, newEndSec - frameSec)
			: newStartSec;

	return { patch: patched, after, from, seekSec };
}

/**
 * Timeline move commit (the founder's "can't move clips left and right"):
 * one finished clip-body drag → ONE undoable UpdateElementsCommand.
 *
 * Free-position tracks (audio/overlay/text) slide the clip inside the gap
 * between its neighbors. The MAIN track is magnetic: the drop position only
 * decides the clip's ORDER (sorted by midpoint, mobile-editor reorder semantics),
 * then the whole track re-lays out butted from 0 — which also heals any
 * gaps left by earlier deletes.
 */
export function commitElementMove({
	editor,
	trackId,
	elementId,
	startSec,
}: {
	editor: EditorCore;
	trackId: string;
	elementId: string;
	startSec: number;
}): void {
	const tracks = editor.scenes.getActiveScene().tracks;
	const track = findTrackInSceneTracks({ tracks, trackId });
	const element = track?.elements.find((el) => el.id === elementId);
	const fps = editor.project.getActive().settings.fps;
	if (!track || !element) return;

	const candidate = mediaTime({
		ticks: roundFrameTicks({
			ticks: Math.max(0, mediaTimeFromSeconds({ seconds: startSec })),
			fps,
		}),
	});
	const isMainTrack = tracks.main.id === trackId;

	if (!isMainTrack) {
		const originalEnd = addMediaTime({ a: element.startTime, b: element.duration });
		let lower = ZERO_MEDIA_TIME;
		let upper: MediaTime | null = null;
		for (const other of track.elements) {
			if (other.id === elementId) continue;
			const otherEnd = addMediaTime({ a: other.startTime, b: other.duration });
			if (otherEnd <= element.startTime) lower = maxMediaTime({ a: lower, b: otherEnd });
			if (other.startTime >= originalEnd) {
				const maxStart = subMediaTime({ a: other.startTime, b: element.duration });
				upper = upper === null || maxStart < upper ? maxStart : upper;
			}
		}
		let next = candidate < lower ? lower : candidate;
		if (upper !== null && next > upper) next = maxMediaTime({ a: lower, b: upper });
		if (next === element.startTime) return;
		editor.command.execute({
			command: new UpdateElementsCommand({
				updates: [{ trackId, elementId, patch: { startTime: next } }],
			}),
		});
		return;
	}

	// Main track: order by midpoint with the dragged clip at its candidate
	// position, then re-butt sequentially from 0 (see commitRebuttedMain). The
	// dragged clip's key is nudged half a tick toward its drag direction so
	// an exact midpoint tie (equal-duration clips with the candidate clamped
	// at 0) resolves in the direction the user pulled instead of silently
	// keeping the old order.
	const dragBias = candidate < element.startTime ? -0.5 : 0.5;
	const ordered = [...track.elements].sort((a, b) => {
		const aMid =
			a.id === elementId
				? candidate + a.duration / 2 + dragBias
				: a.startTime + a.duration / 2;
		const bMid =
			b.id === elementId
				? candidate + b.duration / 2 + dragBias
				: b.startTime + b.duration / 2;
		return aMid - bMid;
	});
	commitRebuttedMain({ editor, orderedIds: ordered.map((el) => el.id) });
}

/**
 * Re-lays the main track out in `orderedIds` order, butted from 0, in ONE
 * undoable TracksSnapshotCommand — and, critically, REWRITES THE ELEMENT
 * ARRAY in that order. Everything downstream assumes `main.elements` is
 * time-sorted (transition squares pair array-adjacent clips, trim bounds
 * read index neighbors, clip virtualization windows by index) — a commit
 * that only patched startTimes left the array stale, which is exactly why
 * the transition square vanished after a reorder (founder, 2026-08-22:
 * it rendered at the OLD array-neighbor boundary, off the end of the
 * timeline). Bails on a stale order (id missing/extra — e.g. an edit
 * landed mid-drag) rather than guessing. The texts, captions, sounds and
 * layers move together with their clips.
 * `changedClip`: a clip of the row in its new form (Speed gives it a new length).
 */
function commitRebuttedMain({
	editor,
	orderedIds,
	changedClip,
}: {
	editor: EditorCore;
	orderedIds: readonly string[];
	changedClip?: TimelineElement;
}): void {
	const before = editor.scenes.getActiveScene().tracks;
	if (orderedIds.length !== before.main.elements.length) return;
	const byId = new Map(before.main.elements.map((el) => [el.id, el]));
	if (changedClip?.type === "video" || changedClip?.type === "image") byId.set(changedClip.id, changedClip);
	let cursor = ZERO_MEDIA_TIME;
	let changed = Boolean(changedClip);
	const rebutted: typeof before.main.elements = [];
	for (const [index, id] of orderedIds.entries()) {
		const el = byId.get(id);
		if (!el) return;
		if (before.main.elements[index]?.id !== id) changed = true;
		const next = el.startTime === cursor ? el : { ...el, startTime: cursor };
		if (next !== el) changed = true;
		cursor = addMediaTime({ a: cursor, b: el.duration });
		rebutted.push(next);
	}
	if (!changed) return;
	const main = { ...before.main, elements: rebutted };
	const { fps } = editor.project.getActive().settings;
	editor.command.execute({
		command: new TracksSnapshotCommand({
			before,
			after: moveWithMainTrack({ tracks: before, main, fps }),
		}),
	});
}

/**
 * Hold-to-reorder commit (long-press mode: clips collapse to
 * uniform tiles, the held one lifts, drop decides its slot). The view
 * hands over the final tile order; this re-butts the main track to it in
 * ONE undoable command. Bails on a stale order (an id missing or extra —
 * e.g. an edit landed mid-drag) rather than guessing.
 */
export function commitMainTrackReorder({
	editor,
	trackId,
	orderedElementIds,
}: {
	editor: EditorCore;
	trackId: string;
	orderedElementIds: string[];
}): void {
	const tracks = editor.scenes.getActiveScene().tracks;
	if (tracks.main.id !== trackId) return;
	commitRebuttedMain({ editor, orderedIds: orderedElementIds });
}

/** Round 21.4 — caption text edited as a plain string (see
 *  caption-text.ts for the timing-preserving rewrite rules). One undoable
 *  UpdateElementsCommand per change, same as every style row. */
export function setCaptionText({
	editor,
	ref,
	words,
	text,
}: {
	editor: EditorCore;
	ref: ElementRef;
	words: readonly CaptionWord[];
	text: string;
}): void {
	editor.command.execute({
		command: new UpdateElementsCommand({
			updates: [
				{
					trackId: ref.trackId,
					elementId: ref.elementId,
					patch: { words: rewriteCaptionWords({ words, newText: text }) },
				},
			],
		}),
	});
}

export function setElementParam({
	editor,
	ref,
	key,
	value,
}: {
	editor: EditorCore;
	ref: ElementRef;
	key: string;
	value: ParamValues[string];
}): void {
	const element = getElement({ editor, ref });
	if (!element) return;
	editor.command.execute({
		command: new UpdateElementsCommand({
			updates: [
				{
					trackId: ref.trackId,
					elementId: ref.elementId,
					patch: { params: { ...element.params, [key]: value } },
				},
			],
		}),
	});
}

/**
 * Set / replace / remove ("none") the main-track transition after a clip —
 * one undoable TransitionsSnapshotCommand per confirm, apply-to-all
 * included. Durations arrive in the sheet's seconds and are stored as ticks
 * (the engine's MediaTime); the placement math clamps at render/export time,
 * so an over-long duration is stored as asked and simply clamps live.
 */
export function setMainTrackTransition({
	editor,
	afterElementId,
	kind,
	durationSec,
	applyToAll,
}: {
	editor: EditorCore;
	afterElementId: string;
	kind: string;
	durationSec: number;
	applyToAll: boolean;
}): void {
	const before = editor.scenes.getActiveTransitions();
	const mainElements = [...editor.scenes.getActiveScene().tracks.main.elements]
		.filter((element) => !("hidden" in element && element.hidden))
		.sort((a, b) =>
			a.startTime !== b.startTime
				? a.startTime - b.startTime
				: a.id.localeCompare(b.id),
		);
	const targets = applyToAll
		? mainElements.slice(0, -1).map((element) => element.id)
		: [afterElementId];

	const byAfterId = new Map(before.map((t) => [t.afterElementId, t]));
	const durationTicks = mediaTimeFromSeconds({
		seconds: Math.max(1 / TICKS_PER_SECOND, durationSec),
	});
	for (const id of targets) {
		if (kind === "none") {
			byAfterId.delete(id);
		} else {
			byAfterId.set(id, {
				id: byAfterId.get(id)?.id ?? `transition-${id}`,
				afterElementId: id,
				kind,
				duration: durationTicks,
			});
		}
	}

	const after = [...byAfterId.values()];
	if (after.length === before.length && after.every((t, i) => t === before[i])) {
		return; // nothing changed — don't pollute the undo stack
	}
	editor.command.execute({
		command: new TransitionsSnapshotCommand({ before, after }),
	});
}

/** The last step of the Speed slider while the finger is on it. */
let speedStep: { elementId: string; command: Command | null } | null = null;

/** The finger left the Speed slider: the next change has its own Undo. */
export function endSpeedChange(): void {
	speedStep = null;
}

/** Speed panel control: flat multiplier + Maintain Pitch, both real
 *  `RetimeConfig` fields consumed by `@/retime` (soundtouchjs pitch shift
 *  at `retime/audio-stretch.ts`, already implemented per plan M8 item 3).
 *  On the main row the later clips follow, and the texts, captions, sounds
 *  and layers move with their clips. The slider calls this for each step: a
 *  step takes the place of the one before it, so one move is one Undo. */
export function setRetime({
	editor,
	ref,
	rate,
	maintainPitch,
}: {
	editor: EditorCore;
	ref: ElementRef;
	rate: number;
	maintainPitch: boolean;
}): void {
	const patch: { retime: RetimeConfig } = { retime: { rate, maintainPitch } };
	const { elementId, trackId } = ref;
	if (speedStep?.elementId === elementId && speedStep.command === editor.command.getLastCommand()) editor.command.undo();
	const { tracks } = editor.scenes.getActiveScene();
	const row = [...tracks.main.elements].sort((a, b) => a.startTime - b.startTime);
	const clip = row.find((element) => element.id === elementId);
	if (clip) {
		commitRebuttedMain({
			editor,
			orderedIds: row.map((element) => element.id),
			changedClip: applyElementUpdate({ element: clip, patch, context: { tracks, trackId } }),
		});
	} else {
		editor.command.execute({ command: new UpdateElementsCommand({ updates: [{ trackId, elementId, patch }] }) });
	}
	speedStep = { elementId, command: editor.command.getLastCommand() };
}

/**
 * A project of 1.0.20 or 1.0.21 can have a hole in the main row, or a clip under another one: there the later clips did not
 * follow after Speed. The film has the clips one after the other all the same, so its texts came late and it ended in black.
 * The row closes when the project opens, and the texts, captions, sounds and layers move with their clips. One Undo brings
 * the old times back.
 */
export function closeMainRow({ editor }: { editor: EditorCore }): void {
	const clips = editor.scenes.getActiveSceneOrNull()?.tracks.main.elements ?? [];
	const row = [...clips].sort((a, b) => a.startTime - b.startTime);
	const { fps } = editor.project.getActive().settings;
	const halfFrame = (TICKS_PER_SECOND * fps.denominator) / fps.numerator / 2;
	let end = 0;
	const closed = row.every((clip) => {
		const onTime = Math.abs(clip.startTime - end) <= halfFrame;
		end += clip.duration;
		return onTime;
	});
	if (!closed) commitRebuttedMain({ editor, orderedIds: row.map((clip) => clip.id) });
}

export function toggleReversed({ editor, ref }: { editor: EditorCore; ref: ElementRef }): void {
	const element = getElement({ editor, ref });
	if (!element) return;
	const current = Boolean(element.params.reversed);
	setElementParam({ editor, ref, key: "reversed", value: !current });
}

// ------------------------------- Effects/Filters/Adjust ---------------------

/** Ensures exactly one instance of `effectType` exists on the element,
 *  returning its effect id. Filters and Adjust are both modeled as a
 *  single instance per element (the common mobile-editor convention: picking a new filter
 *  preset replaces the current one rather than stacking). */
export function ensureSingleEffect({
	editor,
	ref,
	effectType,
}: {
	editor: EditorCore;
	ref: ElementRef;
	effectType: string;
}): string | null {
	const element = getElement({ editor, ref });
	// `element.effects` is an OPTIONAL field on every `VisualElement` variant
	// (video/image/text/sticker/graphic) — an element built via one of the
	// `build*Element` helpers (e.g. `buildStickerElement`) often never sets
	// the key at all rather than setting it to `undefined`, so `"effects"
	// in element` is FALSE for a freshly-inserted element even though its
	// TYPE fully supports effects. Found via real in-browser testing: the
	// Adjust panel got stuck on "Setting up adjustments…" forever for a
	// just-inserted sticker because this used to check key presence
	// instead of element type. `isVisualElement` is the correct check —
	// it tests the element's `type` field, matching how every effects
	// COMMAND (`AddClipEffectCommand` et al.) already gates itself.
	if (!element || !isVisualElement(element)) return null;
	const existing = element.effects?.find((e) => e.type === effectType);
	if (existing) return existing.id;
	const command = new AddClipEffectCommand({ trackId: ref.trackId, elementId: ref.elementId, effectType });
	editor.command.execute({ command });
	return command.getEffectId();
}

export function updateEffectParam({
	editor,
	ref,
	effectId,
	key,
	value,
}: {
	editor: EditorCore;
	ref: ElementRef;
	effectId: string;
	key: string;
	value: ParamValues[string];
}): void {
	editor.command.execute({
		command: new UpdateClipEffectParamsCommand({
			trackId: ref.trackId,
			elementId: ref.elementId,
			effectId,
			params: { [key]: value },
		}),
	});
}

export function removeEffect({
	editor,
	ref,
	effectId,
}: {
	editor: EditorCore;
	ref: ElementRef;
	effectId: string;
}): void {
	editor.command.execute({
		command: new RemoveClipEffectCommand({ trackId: ref.trackId, elementId: ref.elementId, effectId }),
	});
}

export function toggleEffectEnabled({
	editor,
	ref,
	effectId,
}: {
	editor: EditorCore;
	ref: ElementRef;
	effectId: string;
}): void {
	editor.command.execute({
		command: new ToggleClipEffectCommand({ trackId: ref.trackId, elementId: ref.elementId, effectId }),
	});
}

// ---------------------------------- Text ------------------------------------

/** The size of a text goes with the height of the video: in a 9:16 video about 20 letters fit the width at 5, at the usual
 *  15 only 6. */
const TALL_TEXT_SIZE = 5;

/** The biggest size at which "New text" fits the width: its words are about 4 times as wide as the text is high. */
const widestTextSize = ({ width, height }: { width: number; height: number }) =>
	Math.floor((width / height) * (FONT_SIZE_SCALE_REFERENCE / 4.2));

export function insertTextElement({
	editor,
	content,
	fontSize,
}: {
	editor: EditorCore;
	content: string;
	fontSize?: number;
}): ElementRef | null {
	const create = buildTextElement({
		raw: { params: { content, ...(fontSize && { fontSize }) } },
		startTime: editor.playback.getCurrentTime(),
	});
	// In a tall video the new text fits the width, and it is not bigger than the text on top.
	const { canvasSize } = editor.project.getActive().settings;
	const usual = Number(create.params.fontSize);
	const widest = widestTextSize(canvasSize);
	const [top] = editor.scenes.getActiveScene().tracks.overlay.flatMap((track) => (track.type === "text" ? track.elements : []));
	const like = top ? Math.max(TALL_TEXT_SIZE, Number(top.params.fontSize)) : widest < usual ? TALL_TEXT_SIZE : usual;
	if (canvasSize.height > canvasSize.width) create.params.fontSize = Math.min(usual, widest, like);
	const command = new InsertElementCommand({ element: create, placement: { mode: "auto", trackType: "text" } });
	editor.command.execute({ command });
	const trackId = command.getTrackId();
	return trackId ? { trackId, elementId: command.getElementId() } : null;
}

/** "Start with text": a project without a photo or film, tall for a phone. It has one text, 5 seconds, on black. */
export async function createTextProject({ editor, name }: { editor: EditorCore; name: string }): Promise<void> {
	await editor.project.createNewProject({ name, canvasSize: { width: 1080, height: 1920 } });
	insertTextElement({ editor, content: "Your text", fontSize: TALL_TEXT_SIZE });
}

// ----------------------------- Media import ---------------------------------

const IMAGE_DEFAULT_DURATION_SEC = 3;

/** The person picks photos and films. Nothing goes into a project: "New project" makes one only after this. */
export async function loadPickedMedia({ onProgress }: { onProgress?: NativeImportProgressHandler }): Promise<LoadedMedia> {
	return loadMediaFromNative({
		source: await getNativeBridge(),
		kinds: ["video", "image"],
		allowMultiple: true,
		onProgress,
	});
}

/**
 * The timeline's "+" add-clip button (capture-verified chrome,
 * 2026-08-18): native picker -> proxy -> asset registration via the real M4
 * import pipeline, then the imported assets go into the main row at the cut
 * nearest to the playhead (placeLoadedMedia). Returns how many clips landed.
 */
export async function importAndPlaceMedia({
	editor,
	onProgress,
	onFault,
}: {
	editor: EditorCore;
	onProgress?: NativeImportProgressHandler;
	/** Shows why something of the pick did not come in. */
	onFault: (text: string) => void;
}): Promise<number> {
	return placeLoadedMedia({ editor, media: await loadPickedMedia({ onProgress }), onFault });
}

/** The place in the main row whose cut is nearest to the playhead: each clip with its middle before the playhead stays
 *  on the left. At the end of the project it is always the end: a transition makes the project shorter than the row. */
function mainRowIndexAtPlayhead({ editor }: { editor: EditorCore }): number {
	const playhead = editor.playback.getCurrentTime();
	const clips = editor.scenes.getActiveScene().tracks.main.elements;
	if (playhead >= editor.timeline.getTotalDuration()) return clips.length;
	return clips.filter((clip) => clip.startTime + clip.duration / 2 <= playhead).length;
}

/**
 * Puts a pick into the open project: into the main row, at the cut nearest to the playhead, one after the other in the
 * order of the pick. The clips after them move to the right, with the texts, sounds and layers that start on them. Up to
 * 1.0.19 a clip became a layer on top when the playhead was not at the end; in 1.0.20 only the clips moved.
 */
export function placeLoadedMedia({
	editor,
	media,
	onFault,
}: {
	editor: EditorCore;
	media: LoadedMedia;
	/** Shows why something of the pick did not come in. */
	onFault: (text: string) => void;
}): number {
	const projectId = editor.project.getActive().metadata.id;
	const index = mainRowIndexAtPlayhead({ editor });
	const { imported } = addLoadedMedia({
		editor,
		projectId,
		media,
		onFault: (text) => {
			// A clip that the phone could not store went away again: its place in the row closes.
			const row = editor.scenes.getActiveSceneOrNull()?.tracks.main.elements ?? [];
			commitRebuttedMain({ editor, orderedIds: row.map((clip) => clip.id) });
			onFault(text);
		},
		place: (assets) =>
			assets.map(
				(asset, offset) =>
					new InsertElementCommand({
						element: buildElementFromMedia({
							mediaId: asset.id,
							mediaType: asset.type,
							name: asset.name,
							// `||`, not `??`: a native image import probes durationMicros: 0,
							// and a 0-length clip is invisible/untrimmable (found on device
							// 2026-08-19 alongside the image-proxy fix).
							duration: mediaTimeFromSeconds({ seconds: asset.duration || IMAGE_DEFAULT_DURATION_SEC }),
							startTime: ZERO_MEDIA_TIME,
						}),
						placement: { mode: "mainRow", index: index + offset },
					}),
			),
	});
	return imported.length;
}

/**
 * Round 29 (founder: "overlay doesn't mean overlay shape, it means
 * overlay image or video — use the exact same mechanism"): the Overlay
 * panel's add button runs the SAME native import pipeline as the "+"
 * button (picker → custody → proxy → asset), then lands each pick as a
 * picture-in-picture clip: an existing overlay video track with room at
 * the playhead, else a FRESH overlay track (placement mode "newTrack" —
 * plain auto would land on the MAIN track whenever it has space there,
 * which is exactly not what "Overlay" means). Clips start at half scale
 * so they read as PiP over the main video; the preview-gesture/Overlay
 * panel's opacity+blend controls already work on them.
 */
export async function importAndPlaceOverlay({
	editor,
	onProgress,
	onFault,
}: {
	editor: EditorCore;
	onProgress?: NativeImportProgressHandler;
	/** Shows why something of the pick did not come in. */
	onFault: (text: string) => void;
}): Promise<number> {
	const media = await loadPickedMedia({ onProgress });
	const startTime = editor.playback.getCurrentTime();
	const taken = new Set<string>();
	const { imported } = addLoadedMedia({
		editor,
		projectId: editor.project.getActive().metadata.id,
		media,
		onFault,
		place: (assets) =>
			assets.map((asset) => {
				const duration = mediaTimeFromSeconds({
					seconds: asset.duration || IMAGE_DEFAULT_DURATION_SEC,
				});
				const create = buildElementFromMedia({
					mediaId: asset.id,
					mediaType: asset.type,
					name: asset.name,
					duration,
					startTime,
				});
				create.params = {
					...create.params,
					"transform.scaleX": 0.5,
					"transform.scaleY": 0.5,
				};
				const overlayEnd = addMediaTime({ a: startTime, b: duration });
				// All of the pick start at the playhead, so each one needs its own track.
				const freeOverlayTrack = editor.scenes
					.getActiveScene()
					.tracks.overlay.find(
						(track) =>
							track.type === "video" &&
							!taken.has(track.id) &&
							!track.elements.some(
								(el) =>
									el.startTime < overlayEnd &&
									addMediaTime({ a: el.startTime, b: el.duration }) > startTime,
							),
					);
				if (freeOverlayTrack) taken.add(freeOverlayTrack.id);
				return new InsertElementCommand({
					element: create,
					placement: freeOverlayTrack
						? { mode: "explicit", trackId: freeOverlayTrack.id }
						: { mode: "newTrack", trackType: "video" },
				});
			}),
	});
	return imported.length;
}

/**
 * Round 22 (founder: "there needs to be audio import option when u tap
 * audio in menu where it opens up files picker. then puts it in audio
 * track"): Files-picker audio import — native UIDocumentPicker via the
 * same pickMedia bridge (kinds:["audio"]), custody-copied + probed like
 * every other import, then placed on an audio track at the playhead.
 */
export async function importAndPlaceAudio({
	editor,
	onProgress,
	onFault,
}: {
	editor: EditorCore;
	onProgress?: NativeImportProgressHandler;
	/** Shows why something of the pick did not come in. */
	onFault: (text: string) => void;
}): Promise<number> {
	const media = await loadMediaFromNative({ source: await getNativeBridge(), kinds: ["audio"], allowMultiple: true, onProgress });
	const startTime = editor.playback.getCurrentTime();
	const { imported } = addLoadedMedia({
		editor,
		projectId: editor.project.getActive().metadata.id,
		media,
		onFault,
		place: (assets) =>
			assets.map((asset) => {
				const create = buildElementFromMedia({
					mediaId: asset.id,
					mediaType: "audio",
					name: asset.name,
					duration: mediaTimeFromSeconds({ seconds: asset.duration || 1 }),
					startTime,
				});
				return new InsertElementCommand({ element: create, placement: { mode: "auto", trackType: "audio" } });
			}),
	});
	return imported.length;
}

// --------------------------------- Audio ------------------------------------

/**
 * A bundled sound (the Audio panel's list, editor-core `sounds/local-sounds.ts`):
 * the app's own file `public/<bundledPath>`. Blind test round 2: it goes
 * through the SAME import as "Import audio from Files" — native copies it
 * into media custody (pickMedia source "bundled") and the asset gets a
 * sandbox path — so the native preview mix and both native exports read it.
 * The old `data:` URI clip had no media asset: the preview skipped it, the
 * iOS export dropped it and the Android export failed on it.
 */
export async function insertLocalSound({
	editor,
	bundledPath,
	name,
	durationSeconds,
}: {
	editor: EditorCore;
	bundledPath: string;
	name: string;
	durationSeconds: number;
}): Promise<ElementRef | null> {
	const bridge = await getNativeBridge();
	const source: NativeMediaSource = {
		pickMedia: ({ onProgress }) =>
			bridge.pickMedia({ kinds: ["audio"], allowMultiple: false, source: "bundled", bundledPath, onProgress }),
		generateProxy: () => {
			throw new Error("a bundled sound is audio: it needs no proxy");
		},
		toPlaybackUri: (nativeUri) => bridge.toPlaybackUri(nativeUri),
		getMediaRoot: () => bridge.getMediaRoot(),
	};
	const media = await loadMediaFromNative({ source, kinds: ["audio"], allowMultiple: false });
	const startTime = editor.playback.getCurrentTime();
	let command: InsertElementCommand | undefined;
	addLoadedMedia({
		editor,
		projectId: editor.project.getActive().metadata.id,
		media,
		place: ([asset]) => {
			const create = buildElementFromMedia({
				mediaId: asset.id,
				mediaType: "audio",
				name,
				duration: mediaTimeFromSeconds({ seconds: asset.duration || durationSeconds }),
				startTime,
			});
			command = new InsertElementCommand({ element: create, placement: { mode: "auto", trackType: "audio" } });
			return [command];
		},
	});
	const trackId = command?.getTrackId();
	return command && trackId ? { trackId, elementId: command.getElementId() } : null;
}

// -------------------------------- Stickers ----------------------------------

/** Inserts a sticker at the playhead. `name` is the name the Stickers panel
 *  shows ("Albania", "Star"); the timeline clip shows it. Without a name,
 *  editor-core makes one from the sticker id (for a flag, the country code
 *  "AL": blind test round 3, item 4).
 *
 *  Blind test round 4, item 3a: the sticker comes in at the centre of the frame, about
 *  30% of the frame width (it came in at the full contain-fit size and hid the photo and
 *  the text). The scale comes from the source size and the contain-fit
 *  (`newStickerScale`). A bundled flag (640 x 480) or shape (512 x 512) also stores that
 *  size as its intrinsic size, so the renderer, the hit test and the handles use the same
 *  size even when the image reports no natural size; another sticker uses a square. */
export function insertStickerElement({
	editor,
	stickerId,
	name,
}: {
	editor: EditorCore;
	stickerId: string;
	name?: string;
}): ElementRef | null {
	const displayName = name?.trim() ? name.trim() : undefined;
	const source = stickerSourceSize({ stickerId });
	const { width: canvasWidth, height: canvasHeight } = editor.project.getActive().settings.canvasSize;
	const scale = newStickerScale({ canvasWidth, canvasHeight, sourceWidth: source.width, sourceHeight: source.height });
	const intrinsic = source.known ? { intrinsicWidth: source.width, intrinsicHeight: source.height } : {};
	const create = buildStickerElement({ stickerId, name: displayName, startTime: editor.playback.getCurrentTime(), ...intrinsic });
	create.params = {
		...create.params,
		"transform.positionX": 0,
		"transform.positionY": 0,
		"transform.scaleX": scale,
		"transform.scaleY": scale,
	};
	const command = new InsertElementCommand({ element: create, placement: { mode: "auto", trackType: "graphic" } });
	editor.command.execute({ command });
	const trackId = command.getTrackId();
	return trackId ? { trackId, elementId: command.getElementId() } : null;
}

// -------------------------------- Overlay -----------------------------------

/** "Add overlay" — real media picture-in-picture import needs a decoded
 *  `MediaAsset` (plan M4, not built this session — see demo-project.ts's
 *  header). This inserts a bundled shape graphic onto a NEW overlay track
 *  instead, through the exact same `InsertElementCommand` +
 *  `buildGraphicElement` path the demo bootstrap uses, so opacity/blend
 *  mode have something real to act on immediately after tapping it. */
/** Opacity + blend mode both write to the SAME `element.params` keys every
 *  `VisualElement` already has (`opacity`, `blendMode` —
 *  `params/registry.ts`'s `visualElementParams`), so this is exactly
 *  `setElementParam` under a name the Overlay panel's own controls read. */
export const setOverlayOpacity = setElementParam;
export const setOverlayBlendMode = setElementParam;

// -------------------------------- Export sheet ------------------------------

/**
 * Structural stand-in for editor-core's internal `MediaAssetData`
 * (`@/services/storage/types` — `buildEdl()`'s real `mediaAssets` param
 * type, field-for-field identical here). Not imported directly: that
 * subpath is reachable only through `@kneecap/editor-core`'s package.json
 * `"./*"` wildcard fallback (nothing explicitly lists
 * `services/storage/types`), which this package's own standalone `tsc
 * --project tsconfig.json --noEmit` — the exact command
 * scripts/invariants.sh's M8 gate runs — could not resolve (verified
 * directly this session: `Cannot find module
 * '@kneecap/editor-core/services/storage/types'`). `buildEdl` checks its
 * `mediaAssets` argument structurally, not nominally, so matching the shape
 * here satisfies it with no import of the unreachable type needed.
 */
interface EdlMediaAssetInput {
	id: string;
	name: string;
	type: MediaType;
	size: number;
	lastModified: number;
	width?: number;
	height?: number;
	duration?: number;
	fps?: number;
	hasAudio?: boolean;
	ephemeral?: boolean;
	thumbnailUrl?: string;
}

/**
 * Maps the engine's live `MediaAsset[]` (`editor.media.getAssets()`) into
 * the `EdlMediaAssetInput[]` shape `buildEdl()` expects. Kept here rather
 * than inline in `export-sheet.tsx` for the same reason every other
 * engine-facing function in this file lives here: one place that knows the
 * real engine type shapes.
 *
 * `MediaAsset` is `Omit<MediaAssetData, "size" | "lastModified"> & { file:
 * File; url?: string }` (`@kneecap/editor-core`'s own `media/types.ts`) — the
 * two fields it drops are read straight off the asset's real `File` object,
 * not invented, since every `MediaAsset` genuinely wraps one.
 */
export function toEdlMediaAssets({ assets }: { assets: MediaAsset[] }): EdlMediaAssetInput[] {
	return assets.map((asset) => ({
		id: asset.id,
		name: asset.name,
		type: asset.type,
		size: asset.file.size,
		lastModified: asset.file.lastModified,
		width: asset.width,
		height: asset.height,
		duration: asset.duration,
		fps: asset.fps,
		hasAudio: asset.hasAudio,
		ephemeral: asset.ephemeral,
		thumbnailUrl: asset.thumbnailUrl,
		// Custody identities — the EDL asset resolver
		// (buildNativeEdlAssetResolver) reads these; dropping them here
		// starved the resolver and re-broke export (caught 2026-08-20).
		nativeRelativePath: asset.nativeRelativePath,
		sourceNativeRelativePath: asset.sourceNativeRelativePath,
		sourceRotationDegrees: asset.sourceRotationDegrees,
	}));
}

export function setProjectResolution({
	editor,
	canvasSize,
}: {
	editor: EditorCore;
	canvasSize: TCanvasSize;
}): void {
	editor.command.execute({
		command: new UpdateProjectSettingsCommand({ canvasSize, canvasSizeMode: "preset" }),
	});
}

/**
 * The export sheet's resolution (1.0.8, blind test round 4, HIGH 1): the
 * SHORT side of the exported video ("720p" = 720). It does NOT change the
 * canvas. The canvas is the layout space of every position (canvas pixels
 * from the centre) and of the preview; when the export sheet changed it,
 * every sticker and text moved 1.5x farther from the centre at 720p. The
 * export draws the same layout at this size with one scale factor
 * (getExportSize / getExportScale in @kneecap/editor-core/edl).
 */
export function setExportResolution({ editor, shortSide }: { editor: EditorCore; shortSide: number }): void {
	editor.command.execute({ command: new UpdateProjectSettingsCommand({ exportShortSide: shortSide }) });
}

/**
 * The Aspect ratio sheet (1.0.8): the canvas gets the new aspect at its
 * CURRENT short side, so the layout scale (canvas pixels per unit of the
 * short side) does not change. A 1080-class canvas gets the same sizes as
 * before (9:16 = 1080x1920, 16:9 = 1920x1080). Only a canvas of another
 * class (an old project whose canvas a pre-1.0.8 export sheet set to 720p,
 * for example) now keeps its class, instead of a jump to 1080 that moved
 * every element relative to the frame.
 */
export function setProjectAspectRatio({
	editor,
	ratio,
}: {
	editor: EditorCore;
	ratio: { width: number; height: number };
}): void {
	const { width, height } = editor.project.getActive().settings.canvasSize;
	setProjectResolution({ editor, canvasSize: canvasSizeForAspect({ shortSide: Math.min(width, height), ratio }) });
}

/** The canvas of an aspect ratio at a given short side (even pixels). */
export function canvasSizeForAspect({
	shortSide,
	ratio,
}: {
	shortSide: number;
	ratio: { width: number; height: number };
}): TCanvasSize {
	const even = (v: number) => Math.max(2, Math.round(v / 2) * 2);
	return ratio.width >= ratio.height
		? { width: even((shortSide * ratio.width) / ratio.height), height: shortSide }
		: { width: shortSide, height: even((shortSide * ratio.height) / ratio.width) };
}

export function setProjectFps({ editor, fps }: { editor: EditorCore; fps: FrameRate }): void {
	editor.command.execute({ command: new UpdateProjectSettingsCommand({ fps }) });
}

/** Background panel (capture-verified toolbar item, 2026-08-18): a solid
 *  canvas background color through the same settings command the export
 *  sheet's resolution control uses. */
export function setProjectBackground({ editor, color }: { editor: EditorCore; color: string }): void {
	editor.command.execute({
		command: new UpdateProjectSettingsCommand({ background: { type: "color", color } }),
	});
}

// -------------------------------- Playback ----------------------------------

export function togglePlayback({ editor }: { editor: EditorCore }): void {
	if (editor.playback.getIsPlaying()) {
		editor.playback.pause();
	} else {
		// SYNCHRONOUS, first thing in the gesture stack — the iOS WebAudio
		// unlock ritual (see AudioManager.unlock). The engine's own resume
		// runs after async hops and can miss gesture affinity on device.
		editor.audio.unlock();
		editor.playback.play();
	}
}

export function seekToStart({ editor }: { editor: EditorCore }): void {
	editor.playback.seek({ time: ZERO_MEDIA_TIME });
}

export function seekToEnd({ editor }: { editor: EditorCore }): void {
	const tracks = editor.scenes.getActiveSceneOrNull()?.tracks;
	if (!tracks) return;
	editor.playback.seek({ time: calculateTotalDuration({ tracks }) });
}

/** Fixer pass (M7 mount): scrub/seek from the timeline's own float-second
 *  UI coordinate space into a real `editor.playback.seek()` call. The
 *  seconds->ticks conversion happens exactly once, here at the boundary,
 *  via the real `mediaTimeFromSeconds` — never by passing a float through
 *  as if it were already a `MediaTime`. */
export function seekToSeconds({ editor, seconds }: { editor: EditorCore; seconds: number }): void {
	editor.playback.seek({ time: mediaTimeFromSeconds({ seconds: Math.max(0, seconds) }) });
}

export { ZERO_MEDIA_TIME };
export type { MediaTime };

// ------------------------------ cut dead space ------------------------------

export type DeadSpaceCutOutcome =
	| { status: "cut"; pieces: number; removedSec: number }
	| { status: "refused"; reason: DeadSpaceRefusal }
	| { status: "no-source" }
	| { status: "decode-failed" };

/** Resolves the bytes to analyse for a clip, or null when it has no audio. */
function resolveDeadSpaceSource({
	editor,
	element,
}: {
	editor: EditorCore;
	element: TimelineElement;
}): { sourceKey: string; file: File | null; url: string | null; durationSec?: number } | null {
	if (element.type === "audio" && element.sourceType === "library") {
		return { sourceKey: `library:${element.sourceUrl}`, file: null, url: element.sourceUrl };
	}
	if (element.type !== "video" && element.type !== "audio") return null;
	const asset = editor.media.getAssets().find((candidate) => candidate.id === element.mediaId);
	if (!asset) return null;
	// `hasAudio` is only trustworthy when explicitly false — assets imported
	// before the flag existed leave it undefined, and refusing those would
	// disable the button on a user's whole existing library.
	if (asset.hasAudio === false) return null;
	return {
		sourceKey: `media:${asset.id}`,
		file: asset.file ?? null,
		url: asset.url ?? null,
		durationSec: asset.duration,
	};
}

/**
 * "Cut gaps" (founder, 2026-08-25: "add a button so that when i select a
 * clip i can cut all deadspace without speech or any significant audio …
 * the clips that it makes should be concatenated but not connected").
 *
 * Measures the clip's own audio (`media/dead-space.ts`), turns the kept
 * spans into butted-but-separate elements (`timeline/dead-space-cut.ts`),
 * and swaps the whole thing in as ONE `TracksSnapshotCommand` so a single
 * undo puts the clip back however many pieces it became.
 *
 * The main track re-butts end to end afterwards — same magnetic rule as
 * `deleteSelected`, since removing dead space IS a delete and the founder's
 * "the 2 clips don't snap together" complaint applies identically here. The
 * texts, captions, sounds and layers go with their clips, as at Delete.
 * Free-position tracks (overlay/audio) keep their own place: the pieces
 * start where the clip started and the rest of that track doesn't move.
 *
 * Every refusal path leaves the timeline untouched and says why — a button
 * that shreds a music bed because it found no speech in it is worse than a
 * button that declines.
 */
export async function cutDeadSpace({
	editor,
	ref,
	onProgress,
	options,
}: {
	editor: EditorCore;
	ref: ElementRef;
	onProgress?: (progress: { fraction: number | null }) => void;
	options?: Partial<DeadSpaceOptions>;
}): Promise<DeadSpaceCutOutcome> {
	const element = getElement({ editor, ref });
	if (!element) return { status: "no-source" };
	const source = resolveDeadSpaceSource({ editor, element });
	if (!source) return { status: "no-source" };

	let features: FrameFeatures;
	try {
		features = await getSourceDeadSpaceFeatures({
			sourceKey: source.sourceKey,
			file: source.file,
			url: source.url,
			durationSecHint: source.durationSec,
			onProgress,
		});
	} catch (error) {
		console.warn("[kneecap-dead-space] analysis failed:", error);
		return { status: "decode-failed" };
	}

	const retime = "retime" in element ? element.retime : undefined;
	const windowStartSec = mediaTimeToSeconds({ time: element.trimStart });
	const analysis = detectDeadSpace({
		features,
		// Measure the clip's VISIBLE source window only — a floor taken from
		// material this clip doesn't show would set the gate for footage
		// nobody sees.
		window: {
			startSec: windowStartSec,
			endSec:
				windowStartSec +
				getSourceSpanAtClipTime({
					clipTime: mediaTimeToSeconds({ time: element.duration }),
					retime,
				}),
		},
		options: { ...DEFAULT_DEAD_SPACE_OPTIONS, ...options },
	});
	if (analysis.refusal) return { status: "refused", reason: analysis.refusal };

	const pieces = planDeadSpaceCut({
		element,
		segments: analysis.segments,
		fps: editor.project.getActive().settings.fps,
	});
	if (pieces.length === 0) {
		return { status: "refused", reason: "would-remove-everything" };
	}

	const before = editor.scenes.getActiveScene().tracks;
	const { fps } = editor.project.getActive().settings;
	const cut = new TracksSnapshotCommand({
		before,
		after: applyDeadSpaceCutToTracks({ tracks: before, ref, pieces, fps }),
	});
	// The fade to the next clip goes to the last piece.
	const fades = editor.scenes.getActiveTransitions();
	const moved = moveTransition({ transitions: fades, from: ref.elementId, to: pieces[pieces.length - 1].id });
	editor.command.execute({
		command: moved === fades ? cut : new BatchCommand([cut, new TransitionsSnapshotCommand({ before: fades, after: moved })]),
	});
	editor.selection.setSelectedElements({
		elements: [{ trackId: ref.trackId, elementId: pieces[0].id }],
	});

	return {
		status: "cut",
		pieces: pieces.length,
		removedSec: analysis.removedSec,
	};
}

// -------------------------------- keyframes ---------------------------------
// Round 47 (founder: "i want to add keyframes"). The mobile keyframe diamond
// over the engine's per-property keyframe commands — see editor/keyframes.ts
// for the group model. Every mutation below is one undo step: the engine
// batches a multi-path upsert/removal into a single BatchCommand, and easing
// goes through one UpdateElementsCommand.

/** Half a frame: "the playhead is on this keyframe" tolerance. A scrubbed
 *  playhead lands on arbitrary ticks; the frame is the unit mobile editors count
 *  in, and every keyframe this UI writes sits on the frame grid. */
function keyframeToleranceTicks({ editor }: { editor: EditorCore }): number {
	return frameTicksFor({ fps: editor.project.getActive().settings.fps }) / 2;
}

export interface ClipKeyframeState {
	/** Every keyframe on the clip, clip-local ticks, ascending. */
	times: MediaTime[];
	/** The playhead as a clip-local, frame-snapped time. */
	localTime: MediaTime;
	/** The keyframe the playhead is on (± half a frame), else null. */
	onKeyframeTime: MediaTime | null;
	previousTime: MediaTime | null;
	nextTime: MediaTime | null;
	/** The keyframe whose outgoing segment the playhead is inside of — what
	 *  the Graph sheet edits. Null with fewer than two keyframes. */
	segmentTime: MediaTime | null;
}

/** Everything the diamond control and the Graph sheet render from, computed
 *  off the live playhead. Pure read; safe to call during render. */
export function readClipKeyframeState({
	editor,
	ref,
	element = getElement({ editor, ref }),
}: {
	editor: EditorCore;
	ref: ElementRef;
	element?: TimelineElement | null;
}): ClipKeyframeState | null {
	if (!element) return null;
	const fps = editor.project.getActive().settings.fps;
	const toleranceTicks = frameTicksFor({ fps }) / 2;
	const localTime = snapLocalTimeToFrame({
		localTime: clipLocalTime({ element, timelineTime: editor.playback.getCurrentTime() }),
		fps,
		duration: element.duration,
	});
	const times = getClipKeyframeTimes({ animations: element.animations });
	return {
		times,
		localTime,
		onKeyframeTime: findClipKeyframeAtTime({ times, time: localTime, toleranceTicks }),
		previousTime: adjacentClipKeyframeTime({ times, time: localTime, direction: "previous", toleranceTicks }),
		nextTime: adjacentClipKeyframeTime({ times, time: localTime, direction: "next", toleranceTicks }),
		segmentTime: segmentKeyframeTimeAt({ times, time: localTime, toleranceTicks }),
	};
}

/** The diamond tap: on a keyframe → remove it (every group path keyed at
 *  that time; the engine persists the value-at-playhead to the base params
 *  when a channel empties, so nothing visibly jumps); otherwise → add one
 *  holding the clip's current position/scale/rotation/opacity. */
export function toggleClipKeyframeAtPlayhead({
	editor,
	ref,
}: {
	editor: EditorCore;
	ref: ElementRef;
}): "added" | "removed" | null {
	const element = getElement({ editor, ref });
	if (!element) return null;
	const state = readClipKeyframeState({ editor, ref, element });
	if (!state) return null;
	if (state.onKeyframeTime !== null) {
		const removals = buildClipKeyframeRemovals({ ref, element, time: state.onKeyframeTime });
		if (removals.length === 0) return null;
		editor.timeline.removeKeyframes({ keyframes: removals });
		return "removed";
	}
	editor.timeline.upsertKeyframes({
		keyframes: buildClipKeyframeUpserts({ ref, element, localTime: state.localTime }),
	});
	return "added";
}

/** ‹ › arrows: seek the playhead to the neighbouring keyframe. Returns
 *  false when there is none in that direction. */
export function seekToClipKeyframe({
	editor,
	ref,
	direction,
}: {
	editor: EditorCore;
	ref: ElementRef;
	direction: "previous" | "next";
}): boolean {
	const element = getElement({ editor, ref });
	if (!element) return false;
	const state = readClipKeyframeState({ editor, ref, element });
	const target = direction === "previous" ? state?.previousTime : state?.nextTime;
	if (target === null || target === undefined) return false;
	seekToClipKeyframeTime({ editor, ref, time: target });
	return true;
}

/** Tap on a diamond drawn on the clip: land the playhead exactly on it. */
export function seekToClipKeyframeTime({
	editor,
	ref,
	time,
}: {
	editor: EditorCore;
	ref: ElementRef;
	time: MediaTime;
}): void {
	const element = getElement({ editor, ref });
	if (!element) return;
	editor.playback.seek({ time: mediaTime({ ticks: element.startTime + time }) });
}

/** Graph sheet: set how the value travels from the keyframe at `time` to the
 *  next one, on every keyed group path, as ONE undoable command. Returns
 *  false when nothing changed (no keyframe there, or it is the last one). */
export function setClipKeyframeEasing({
	editor,
	ref,
	time,
	easing,
}: {
	editor: EditorCore;
	ref: ElementRef;
	time: MediaTime;
	easing: ClipKeyframeEasing;
}): boolean {
	const element = getElement({ editor, ref });
	if (!element) return false;
	const animations = applyClipKeyframeEasing({ animations: element.animations, time, easing });
	if (animations === element.animations) return false;
	editor.timeline.updateElements({
		updates: [{ trackId: ref.trackId, elementId: ref.elementId, patch: { animations } }],
	});
	return true;
}

/** Panel sliders for a group property (opacity today): once the clip has
 *  keyframes, a change writes a keyframe at the playhead — the
 *  auto-add — instead of the base param the animation would override
 *  anyway. Un-keyed clips take the plain param write. Each slider tick is
 *  one command either way, same as `setElementParam` already is. */
export function setVisualParamKeyframeAware({
	editor,
	ref,
	key,
	value,
}: {
	editor: EditorCore;
	ref: ElementRef;
	key: string;
	value: ParamValues[string];
}): void {
	const element = getElement({ editor, ref });
	if (!element) return;
	if (isClipKeyframePath(key) && typeof value === "number" && hasClipKeyframes({ animations: element.animations })) {
		const state = readClipKeyframeState({ editor, ref, element });
		if (!state) return;
		editor.timeline.upsertKeyframes({
			keyframes: buildClipKeyframeUpserts({
				ref,
				element,
				localTime: state.localTime,
				overrides: { [key]: value },
			}),
		});
		return;
	}
	setElementParam({ editor, ref, key, value });
}

export { hasClipKeyframes };
