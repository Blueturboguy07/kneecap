import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { TICKS_PER_SECOND, type EditorCore, type NativeImportProgress } from "@kneecap/editor-core";
import { cn } from "../../lib/cn";
import { shownError } from "../../lib/shown-error";
import { isVisualElement, type ElementRef, type TimelineElement, type VisualElement } from "@kneecap/editor-core/timeline";
import { mediaTime, mediaTimeToSeconds, type MediaTime } from "@kneecap/editor-core/wasm";
import { getExportSize } from "@kneecap/editor-core/edl";
import { TopBar } from "./top-bar";
import { PlaybackBar } from "./playback-bar";
import { PreviewStage } from "./preview-stage";
import { PreviewRenderer } from "./preview-renderer";
import { BottomToolbar } from "../bottom-toolbar";
import { SubToolbar, type ToolbarItemDef } from "../sub-toolbar";
import { PRIMARY_TOOLBAR_ITEMS, type PrimaryToolId } from "./toolbar-defs";
import { TimelineView } from "../timeline/timeline-view";
import { EditPanel } from "../panels/edit-panel";
import { AudioPanel } from "../panels/audio-panel";
import { TextPanel } from "../panels/text-panel";
import { StickersPanel } from "../panels/stickers-panel";
import { OverlayPanel } from "../panels/overlay-panel";
import { EffectsPanel } from "../panels/effects-panel";
import { FiltersPanel } from "../panels/filters-panel";
import { AdjustPanel } from "../panels/adjust-panel";
import { CaptionsPanel } from "../panels/captions-panel";
import { ExportSheet } from "../panels/export-sheet";
import { KeyframeGraphSheet } from "../panels/keyframe-graph-sheet";
import { KeyframeControl } from "../timeline/keyframe-control";
import { getClipKeyframeEasing } from "../../editor/keyframes";
import {
	useLiveEditor,
	useSelectedElement,
	useCurrentTimeSeconds,
	useIsPlaying,
	useProjectDurationSeconds,
	useProjectSettings,
	useSceneTransitions,
} from "../../editor/use-live-editor";
import { bootstrapDemoProject } from "../../editor/demo-project";
import { useMediaImport } from "../../editor/use-media-import";
import { useTimelineProjectVM } from "../../editor/use-timeline-project-vm";
import {
	splitAtPlayhead,
	deleteSelected,
	duplicateSelected,
	setRetime,
	endSpeedChange,
	setElementParam,
	selectElement,
	insertTextElement,
	isVideoEmpty,
	importAndPlaceOverlay,
	setMainTrackTransition,
	togglePlayback,
	seekToSeconds,
	importAndPlaceMedia,
	setProjectAspectRatio,
	setProjectBackground,
	commitElementTrim,
	scrubElementTrim,
	commitElementMove,
	commitMainTrackReorder,
	cutDeadSpace,
	readClipKeyframeState,
	toggleClipKeyframeAtPlayhead,
	seekToClipKeyframe,
	seekToClipKeyframeTime,
	setClipKeyframeEasing,
	type DeadSpaceCutOutcome,
} from "../../editor/actions";
import { Scissors, ScissorsLineDashed, Trash2, CopyPlus, SlidersHorizontal, Spline, Type } from "lucide-react";
import { PanelSheet } from "../panel-sheet";
import { SheetHeader } from "../sheet-header";
import { ProgressOverlay } from "../progress-overlay";

type SheetId = PrimaryToolId | "export" | "graph";

interface EditorShellProps {
	className?: string;
	/** Back (top-left arrow) tap handler — `TopBar` has always rendered that
	 *  arrow, but nothing here ever wired it to anything (dead button; the
	 *  M8 dev harness page never needed a "back" destination). Optional and
	 *  undefined by default so the dev harness's existing bare `<EditorShell
	 *  />` keeps behaving exactly as before. The real app (apps/mobile)
	 *  passes its own "back to project list" callback. */
	onBack?: () => void;
	/** Runs once on mount, before the shell renders live editor chrome —
	 *  defaults to the M8 dev-harness demo project (`bootstrapDemoProject`,
	 *  text/sticker/graphic/library-audio elements pre-inserted) so every
	 *  existing caller of bare `<EditorShell />` (the `/dev/mobile-editor`
	 *  page) keeps working unchanged. The real app already creates or loads
	 *  a REAL project via `ProjectManager` (`editor.project.createNewProject`
	 *  / `.loadProject`) before ever mounting this component, so it passes a
	 *  no-op here instead — bootstrapping the demo project on top of an
	 *  already-active real one would be wrong, not just redundant. */
	bootstrap?: () => Promise<unknown>;
	/** TopBar's `extra`. */
	topBarExtra?: ReactNode;
	/** Why something of the first pick ("New project") did not come in. */
	importFault?: string | null;
	/** "Start with text": the Text panel is open, and the words of the selected text are marked for typing. */
	typeText?: boolean;
}

/** Selected-clip actions, mobile-editor style: the frequent verbs live DIRECTLY
 *  on the contextual row — Delete especially must never be two taps deep
 *  behind a sheet (founder feedback 2026-08-19: "delete not popping up is
 *  the most critical thing"). "Edit" still opens the full sheet for the
 *  rest (trim readouts, per-clip params). */
const CONTEXTUAL_ITEMS: ToolbarItemDef[] = [
	{ id: "split", label: "Split", icon: Scissors },
	{ id: "delete", label: "Delete", icon: Trash2 },
	{ id: "duplicate", label: "Duplicate", icon: CopyPlus },
	{ id: "edit", label: "Edit", icon: SlidersHorizontal },
];

/** Round 42 (founder: "add a button so that when i select a clip i can cut
 *  all deadspace without speech or any significant audio"): only clips that
 *  CAN carry audio get it — offering "Cut gaps" on a sticker would be a
 *  button that can only ever decline. */
const CUT_GAPS_ITEM: ToolbarItemDef = { id: "cut-gaps", label: "Cut gaps", icon: ScissorsLineDashed };

const AUDIBLE_ELEMENT_TYPES = new Set(["video", "audio"]);

/** Human-readable outcome for the chrome strip. Every refusal names the
 *  reason: a button that silently does nothing reads as broken. */
function describeDeadSpaceCut({ outcome }: { outcome: DeadSpaceCutOutcome }): string {
	switch (outcome.status) {
		case "cut":
			return `Cut ${outcome.pieces} clip${outcome.pieces === 1 ? "" : "s"} — ${outcome.removedSec.toFixed(1)}s of dead space removed`;
		case "no-source":
			return "This clip has no audio to measure.";
		case "decode-failed":
			return "Couldn't read this clip's audio.";
		case "refused":
			switch (outcome.reason) {
				case "no-audio":
					return "This clip's audio is silent all the way through.";
				case "no-dynamic-range":
					return "No clear quiet parts here — the audio never drops far enough below the rest to call it dead space.";
				case "nothing-to-cut":
					return "Nothing to cut — every gap here is shorter than a pause worth removing.";
				case "too-fragmented":
					return "That would make hundreds of tiny clips. Nothing changed.";
				case "would-remove-everything":
					return "That would remove almost the whole clip. Nothing changed.";
			}
	}
}

/** Round 22 (founder: "there should be an edit text button in the menu
 *  when i select it"): text and caption clips get a direct Edit-text verb
 *  that opens the panel with their content field. */
const EDIT_TEXT_ITEM: ToolbarItemDef = { id: "edit-text", label: "Edit text", icon: Type };

/** Round 47: the "Graph" verb — keyframe easing presets — appears on
 *  the contextual row once the selected clip has a keyframe. */
const GRAPH_ITEM: ToolbarItemDef = { id: "graph", label: "Graph", icon: Spline };

/** The contextual row for a selection: type-specific lead verb, the direct
 *  verbs, then situational extras, with the sheet-opening "Edit" last. */
function buildContextualItems({
	element,
	hasKeyframes,
}: {
	element: TimelineElement;
	hasKeyframes: boolean;
}): ToolbarItemDef[] {
	const lead = element.type === "text" || element.type === "caption" ? [EDIT_TEXT_ITEM] : [];
	const extras: ToolbarItemDef[] = [];
	if (AUDIBLE_ELEMENT_TYPES.has(element.type)) extras.push(CUT_GAPS_ITEM);
	if (hasKeyframes) extras.push(GRAPH_ITEM);
	// Before "Edit": the direct verbs stay together and the sheet-opener
	// stays last.
	return [...lead, ...CONTEXTUAL_ITEMS.slice(0, -1), ...extras, ...CONTEXTUAL_ITEMS.slice(-1)];
}

function formatKeyframeTime(time: MediaTime): string {
	return `${mediaTimeToSeconds({ time }).toFixed(2)}s`;
}

/** The editor is on the screen and quiet by then. */
const AUDIO_WARM_UP_DELAY_MS = 600;

const VISUAL_ONLY_SHEETS = new Set<SheetId>(["effects", "filters", "adjust"]);

function formatTimecode(seconds: number): string {
	const clamped = Math.max(0, seconds);
	const mm = Math.floor(clamped / 60);
	const ss = Math.floor(clamped % 60);
	return `${String(mm).padStart(2, "0")}:${String(ss).padStart(2, "0")}`;
}

/** The reference editor's top-bar pill reads "AI UHD" when AI-upscaled export is armed;
 *  kneecap has no upscaler, so the pill honestly shows the project's real
 *  export resolution class and opens the export sheet where it's changed. */
function resolutionLabelFor({ width, height }: { width: number; height: number }): string {
	const shortEdge = Math.min(width, height);
	if (shortEdge >= 2160) return "4K";
	if (shortEdge >= 1440) return "2K";
	if (shortEdge >= 1080) return "1080p";
	if (shortEdge >= 720) return "720p";
	return `${shortEdge}p`;
}

const RATIO_PRESETS: { label: string; width: number; height: number }[] = [
	{ label: "9:16", width: 1080, height: 1920 },
	{ label: "16:9", width: 1920, height: 1080 },
	{ label: "1:1", width: 1080, height: 1080 },
	{ label: "4:5", width: 1080, height: 1350 },
	{ label: "3:4", width: 1080, height: 1440 },
];

const BACKGROUND_PRESETS = ["#000000", "#FFFFFF", "#101010", "#1E3A5F", "#4A1942", "#0F3D2E", "#5C1A1A"];

/**
 * M8 editor chrome — composes the top bar, preview placeholder, playback
 * controls, M7's timeline surface, primary + contextual toolbars, and every
 * v1 panel/export sheet into one mountable component. This is what the M8
 * dev harness page renders; it is also the shape a real mobile screen route
 * would compose (same components, same wiring), not harness-only
 * scaffolding.
 *
 * Fixer pass: `TimelineView` (M7) is now mounted here, fed by
 * `useTimelineProjectVM()` — a live mapping of the real `EditorCore` scene
 * graph, not `mock-data.ts`'s synthetic stress project. This is the first
 * place in the repo where a real project's timeline, panels/export chrome,
 * and preview all compose together. Scrubbing the real timeline calls
 * `editor.playback.seek()` through `seekToSeconds`. Trim/reorder gestures
 * inside `TimelineView` still do not write back to editor-core commands —
 * that gap was already disclosed in timeline-view.tsx's own
 * `handleTrimCommit` comment and is unrelated to the mounting gap this pass
 * closes; it needs its own follow-up wiring pass.
 *
 * Structural-gap fixer pass (kneecap "close the mobile shipping gap"): this
 * is now ALSO what `apps/mobile` mounts as the real app's editor screen, not
 * only the dev harness — see `bootstrap`/`onBack` above for the two knobs
 * that made that possible without forking the component.
 */
export function EditorShell({ className, onBack, bootstrap, topBarExtra, importFault, typeText = false }: EditorShellProps) {
	const editor = useLiveEditor();
	const [ready, setReady] = useState(false);
	const [activeSheet, setActiveSheet] = useState<SheetId | null>(typeText ? "text" : null);
	const [typeAtOnce, setTypeAtOnce] = useState(typeText);
	/** The step that put in the words "Your text" ("Start with text"). */
	const sampleText = useRef(editor.command.getLastCommand());
	/**
	 * Fullscreen preview is an IN-APP expansion, not the Fullscreen API.
	 * `Element.requestFullscreen` is unimplemented in WKWebView for anything
	 * but a <video>, so on iOS — half this app's target — the real API
	 * cannot expand a composited canvas at all. A layout state works
	 * identically on both platforms, keeps the playback bar reachable so
	 * there is always a way back out, and is what the reference editor does.
	 */
	const [isPreviewFullscreen, setIsPreviewFullscreen] = useState(false);
	/** Transient error strip for chrome-level actions that have no panel of
	 *  their own to show failure in (the timeline's "+" import button —
	 *  panels like Export/Captions render their own error states). A failed
	 *  bridge call must degrade to a message, never an unhandled rejection:
	 *  on the founder's iPhone a dead pickMedia call surfaced as a
	 *  whole-app death screen (2026-08-18). */
	const [chromeError, setChromeError] = useState<string | null>(null);
	const { isImporting, cover: importCover, runImport } = useMediaImport();
	const timelineProject = useTimelineProjectVM();

	// Engine-backed transitions -> the TimelineView's Record<afterClipId, vm>
	// shape (ticks -> seconds). Memoized on the stable engine array.
	const sceneTransitions = useSceneTransitions();
	const transitionsVM = useMemo(() => {
		const vm: Record<string, { kind: string; durationSec: number }> = {};
		for (const transition of sceneTransitions) {
			vm[transition.afterElementId] = {
				kind: transition.kind,
				durationSec: transition.duration / TICKS_PER_SECOND,
			};
		}
		return vm;
	}, [sceneTransitions]);

	const reportChromeError = (error: unknown) => {
		setChromeError(shownError(error));
	};

	/** Neutral (non-error) chrome strip — "nothing to cut" is a RESULT, not a
	 *  failure, and the red error treatment reads as a crash. */
	const [chromeNotice, setChromeNotice] = useState<string | null>(null);
	/** The person pressed Export, and the video was empty. */
	const [needsContent, setNeedsContent] = useState(false);
	/** Non-null while a clip's audio is being decoded and measured. The first
	 *  analysis of a long clip is seconds of silent work; without this the
	 *  verb looks dead, exactly like the import flow did before its overlay. */
	const [deadSpaceProgress, setDeadSpaceProgress] = useState<{
		percent: number;
	} | null>(null);

	const runCutDeadSpace = ({ ref }: { ref: ElementRef }) => {
		if (deadSpaceProgress) return; // one analysis at a time
		setChromeError(null);
		setChromeNotice(null);
		setDeadSpaceProgress({ percent: 0 });
		cutDeadSpace({
			editor,
			ref,
			onProgress: ({ fraction }) =>
				setDeadSpaceProgress({
					percent: fraction === null ? 0 : Math.round(fraction * 100),
				}),
		})
			.then((outcome) => setChromeNotice(describeDeadSpaceCut({ outcome })))
			.catch(reportChromeError)
			.finally(() => setDeadSpaceProgress(null));
	};

	/** Shared picker→custody→proxy import flow with the ProgressOverlay —
	 *  the "+" button (main track) and the Overlay panel (PiP tracks) run
	 *  the EXACT same mechanism, differing only in where clips land. */
	const runMediaImport = (
		importer: (args: {
			editor: EditorCore;
			onProgress: (p: NativeImportProgress) => void;
			onFault: (text: string) => void;
		}) => Promise<number>,
	) => {
		if (isImporting) return; // one import at a time
		setChromeError(null);
		runImport((onProgress) => importer({ editor, onProgress, onFault: reportChromeError })).catch(reportChromeError);
	};

	useEffect(() => {
		if (importFault) reportChromeError(importFault);
	}, [importFault]);

	useEffect(() => {
		(bootstrap ?? bootstrapDemoProject)().then(() => setReady(true));
		// eslint-disable-next-line react-hooks/exhaustive-deps -- `bootstrap`/`bootstrapDemoProject` are meant to run exactly once per mount (the demo bootstrap is itself idempotent via its own module-level cache — see demo-project.ts — and re-running a real caller's bootstrap on every render would be wrong, not just wasteful); depending on `bootstrap` would re-run this whenever a caller passes a fresh closure identity, which apps/mobile's own memoized `NOOP_BOOTSTRAP` avoids but nothing enforces.
	}, []);

	// The audio context for the first play is made here, after the editor shows
	// (AudioManager.warmUp). Not on the iPhone: there it takes 8 ms, not 100.
	useEffect(() => {
		if (!ready || !/Chrome\//.test(navigator.userAgent)) return;
		const timer = setTimeout(() => editor.audio.warmUp(), AUDIO_WARM_UP_DELAY_MS);
		return () => clearTimeout(timer);
	}, [ready, editor]);

	// Out of the editor nothing plays: the film went on with its sound on the Projects page.
	useEffect(
		() => () => {
			editor.playback.pause();
			editor.audio.rest();
		},
		[editor],
	);

	const [selectedRef, selectedElement] = useSelectedElement();
	const currentTimeSeconds = useCurrentTimeSeconds();
	const durationSeconds = useProjectDurationSeconds();
	const isPlaying = useIsPlaying();
	// Blind test round 3, item 3: a selector subscription to the project settings. The
	// shell re-renders when the export sheet (setExportResolution), the Aspect ratio
	// sheet or the Background sheet changes them, so the top-bar chip, the preview size
	// and the active ratio and colour always show the current settings.
	const projectSettings = useProjectSettings();

	if (!ready) {
		return (
			<div className={cn("cc-editor-shell", className)} data-kneecap-theme="kneecap-mobile">
				<p className="cc-panel-note">Loading the project…</p>
			</div>
		);
	}

	const project = editor.project.getActive();
	const settings = projectSettings ?? project.settings;
	const background = settings.background;
	const backgroundColor = background.type === "color" ? background.color : "#000000";
	const visualElement: VisualElement | null =
		selectedElement && isVisualElement(selectedElement) ? selectedElement : null;

	// Round 47: keyframe chrome reads the live playhead — the shell already
	// re-renders per playback tick/seek via useCurrentTimeSeconds above.
	const keyframeState =
		selectedRef && visualElement
			? readClipKeyframeState({ editor, ref: selectedRef, element: visualElement })
			: null;
	const keyframeSegmentEasing =
		visualElement && keyframeState && keyframeState.segmentTime !== null
			? getClipKeyframeEasing({ animations: visualElement.animations, time: keyframeState.segmentTime })
			: null;
	const keyframeSegmentLabel = (() => {
		if (!keyframeState || keyframeState.segmentTime === null) return null;
		const index = keyframeState.times.indexOf(keyframeState.segmentTime);
		const next = keyframeState.times[index + 1];
		if (next === undefined) return null;
		return `${formatKeyframeTime(keyframeState.segmentTime)} → ${formatKeyframeTime(next)}`;
	})();

	const closeSheet = () => {
		// "Start with text", and the person typed nothing: "Your text" does not stay in the film. Redo brings it back.
		if (typeAtOnce && editor.command.getLastCommand() === sampleText.current) editor.command.undo();
		setActiveSheet(null);
		setTypeAtOnce(false); // later "Edit text" does not mark the words
	};
	/** The clip-tools bar (SubToolbar) shows while a clip is selected. Blind test round 3,
	 *  item 8: `cc-editor-shell--clip-tools` makes the bar take its height from the
	 *  preview, not from the timeline (components.css), so the timeline keeps its height
	 *  and no track goes under the bar. */
	const showClipTools = Boolean(selectedRef && selectedElement);
	const scene = editor.scenes.getActiveSceneOrNull();
	const isEmpty = scene !== null && isVideoEmpty(scene.tracks);
	/** An empty video would be a black film. */
	const openExport = () => (isEmpty ? setNeedsContent(true) : setActiveSheet("export"));
	// Not over an open sheet: it lay on the button "Add text".
	const notice = chromeNotice ?? (needsContent && isEmpty && !activeSheet ? "This video is empty. Add text, a photo or a video first." : null);

	return (
		<div
			className={cn(
				"cc-editor-shell",
				isPreviewFullscreen && "cc-editor-shell--preview-fullscreen",
				showClipTools && "cc-editor-shell--clip-tools",
				className,
			)}
			data-kneecap-theme="kneecap-mobile"
		>
			<TopBar
				onClose={onBack}
				// 1.0.8: the export size (the export sheet sets it); the canvas is the layout.
				resolutionLabel={resolutionLabelFor(getExportSize({ settings }))}
				onOpenExportSettings={openExport}
				onExport={openExport}
				extra={topBarExtra}
			/>
			{/* NO tap-to-play on the stage (founder, 2026-08-22): the tap fired
			    on the pointer-up that ENDED a preview gesture too — releasing
			    a caption resize/text edit started playback. Play/pause lives
			    on the PlaybackBar button ONLY (supersedes the 2026-08-20
			    tap-to-toggle round). */}
			<PreviewStage
				canvasWidth={settings.canvasSize.width}
				canvasHeight={settings.canvasSize.height}
				backgroundColor={backgroundColor}
			>
				{/* Real frame rendering (CanvasRenderer -> wgpu compositor) —
				    replaces the chrome-only text-span placeholder; the renderer
				    draws text/sticker/overlay/video elements with their actual
				    params (opacity/blendMode included), so the span's partial
				    re-implementation of that is gone with it. */}
				<PreviewRenderer />
				{isEmpty && !activeSheet && <p className="cc-preview-stage__hint">This video is empty. Add text, a photo or a video.</p>}
			</PreviewStage>
			<PlaybackBar
				isPlaying={isPlaying}
				onPlayPause={() => togglePlayback({ editor })}
				onUndo={() => editor.command.undo()}
				onRedo={() => editor.command.redo()}
				canUndo={editor.command.canUndo()}
				canRedo={editor.command.canRedo()}
				isPreviewFullscreen={isPreviewFullscreen}
				onToggleFullscreen={() => setIsPreviewFullscreen((on) => !on)}
			/>

			{timelineProject && (
				<div className="cc-editor-shell__timeline">
					{/* No helper chips left of the main track (App Store rule 2.1, completeness): the
					    "Mute clip audio", "AI clipper" and "Cover" chips did nothing, so they are gone. */}
					<TimelineView
						project={timelineProject}
						onTimeChange={({ timeSec }) => seekToSeconds({ editor, seconds: timeSec })}
						onSelectClip={({ clipId, trackId }) =>
							selectElement({ editor, ref: { trackId, elementId: clipId } })
						}
						selectedClipId={selectedRef?.elementId ?? null}
						onClearSelection={() => selectElement({ editor, ref: null })}
						onTrimClip={({ clipId, trackId, edge, boundarySec }) =>
							commitElementTrim({ editor, trackId, elementId: clipId, edge, boundarySec })
						}
						onTrimScrub={({ clipId, trackId, edge, boundarySec }) =>
							scrubElementTrim({ editor, trackId, elementId: clipId, edge, boundarySec })
						}
						onMoveClip={({ clipId, trackId, startSec }) =>
							commitElementMove({ editor, trackId, elementId: clipId, startSec })
						}
						onReorderMainTrack={({ trackId, orderedClipIds }) =>
							commitMainTrackReorder({ editor, trackId, orderedElementIds: orderedClipIds })
						}
						onKeyframeTap={({ clipId, trackId, keyframeId }) => {
							const keyframe = timelineProject.tracks
								.find((t) => t.id === trackId)
								?.clips.find((c) => c.id === clipId)
								?.keyframes?.find((k) => k.id === keyframeId);
							const ref = { trackId, elementId: clipId };
							selectElement({ editor, ref });
							if (keyframe?.timeTicks !== undefined) {
								seekToClipKeyframeTime({ editor, ref, time: mediaTime({ ticks: keyframe.timeTicks }) });
							}
						}}
						keyframeControl={
							selectedRef && visualElement && keyframeState ? (
								<KeyframeControl
									isOnKeyframe={keyframeState.onKeyframeTime !== null}
									canPrevious={keyframeState.previousTime !== null}
									canNext={keyframeState.nextTime !== null}
									onToggle={() => toggleClipKeyframeAtPlayhead({ editor, ref: selectedRef })}
									onPrevious={() => seekToClipKeyframe({ editor, ref: selectedRef, direction: "previous" })}
									onNext={() => seekToClipKeyframe({ editor, ref: selectedRef, direction: "next" })}
								/>
							) : null
						}
						transitions={transitionsVM}
						onTransitionCommit={({ afterClipId, kind, durationSec, applyToAll }) =>
							setMainTrackTransition({
								editor,
								afterElementId: afterClipId,
								kind,
								durationSec,
								applyToAll,
							})
						}
						currentTimeLabel={`${formatTimecode(currentTimeSeconds)} / ${formatTimecode(durationSeconds)}`}
						playbackTimeSec={currentTimeSeconds}
						isPlaying={isPlaying}
						onAddClip={() => runMediaImport(importAndPlaceMedia)}
						showAddAudio={!timelineProject.tracks.some((t) => t.kind === "audio")}
						onAddAudio={() => setActiveSheet("audio")}
						onQuickAddAudio={() => setActiveSheet("audio")}
						onQuickAddText={() => setActiveSheet("text")}
					/>
				</div>
			)}

			{chromeError && (
				<button type="button" className="cc-chrome-error" onClick={() => setChromeError(null)}>
					{chromeError}
				</button>
			)}

			{notice && (
				<button
					type="button"
					className="cc-chrome-error cc-chrome-error--notice"
					onClick={() => {
						setChromeNotice(null);
						setNeedsContent(false);
					}}
				>
					{notice}
				</button>
			)}

			{importCover}

			{deadSpaceProgress && (
				<ProgressOverlay percent={deadSpaceProgress.percent} label="Listening for dead space…" />
			)}

			{showClipTools && selectedRef && selectedElement && (
				<SubToolbar
					items={buildContextualItems({
						element: selectedElement,
						hasKeyframes: (keyframeState?.times.length ?? 0) > 0,
					})}
					activeId={activeSheet}
					onSelect={(id) => {
						if (id === "edit-text") {
							setActiveSheet(selectedElement.type === "caption" ? "captions" : "text");
							return;
						}
						if (id === "graph") {
							setActiveSheet("graph");
							return;
						}
						// Direct verbs act immediately; only "edit" opens a sheet.
						if (id === "split") {
							splitAtPlayhead({ editor, ref: selectedRef });
							return;
						}
						if (id === "delete") {
							deleteSelected({ editor, refs: [selectedRef] });
							return;
						}
						if (id === "duplicate") {
							duplicateSelected({ editor, refs: [selectedRef] });
							return;
						}
						if (id === "cut-gaps") {
							runCutDeadSpace({ ref: selectedRef });
							return;
						}
						setActiveSheet(id as SheetId);
					}}
				/>
			)}

			<BottomToolbar items={PRIMARY_TOOLBAR_ITEMS} activeId={activeSheet} onSelect={(id) => setActiveSheet(id as SheetId)} />

			{activeSheet === "edit" && selectedRef && selectedElement && (
				<EditPanel
					elementRef={selectedRef}
					element={selectedElement}
					onClose={closeSheet}
					onSplit={() => splitAtPlayhead({ editor, ref: selectedRef })}
					onDelete={() => {
						deleteSelected({ editor, refs: [selectedRef] });
						closeSheet();
					}}
					onDuplicate={() => duplicateSelected({ editor, refs: [selectedRef] })}
					onCutDeadSpace={
						AUDIBLE_ELEMENT_TYPES.has(selectedElement.type)
							? () => {
									closeSheet();
									runCutDeadSpace({ ref: selectedRef });
								}
							: undefined
					}
					onSetSpeed={({ rate, maintainPitch }) => setRetime({ editor, ref: selectedRef, rate, maintainPitch })}
					onSpeedDone={endSpeedChange}
					onSetVolume={(db) => setElementParam({ editor, ref: selectedRef, key: "volume", value: db })}
					onSetMuted={(muted) => setElementParam({ editor, ref: selectedRef, key: "muted", value: muted })}
				/>
			)}

			{activeSheet === "audio" && (
				<AudioPanel editor={editor} onClose={closeSheet} onInserted={(ref) => selectElement({ editor, ref })} />
			)}

			{activeSheet === "text" && (
				<TextPanel
					editor={editor}
					elementRef={selectedElement?.type === "text" ? selectedRef : null}
					element={selectedElement?.type === "text" ? selectedElement : null}
					typeAtOnce={typeAtOnce}
					onClose={closeSheet}
					onAddText={() => {
						const ref = insertTextElement({ editor, content: "New text" });
						if (ref) selectElement({ editor, ref });
					}}
				/>
			)}

			{activeSheet === "stickers" && (
				<StickersPanel editor={editor} onClose={closeSheet} onInserted={(ref) => selectElement({ editor, ref })} />
			)}

			{activeSheet === "overlay" && (
				<OverlayPanel
					editor={editor}
					elementRef={selectedRef}
					element={visualElement}
					onClose={closeSheet}
					onAddOverlay={() => {
						// Overlay = picture-in-picture MEDIA (founder, 2026-08-23:
						// "overlay doesn't mean overlay shape") — the same
						// import mechanism as the "+" button, landing on an
						// overlay track. Close the sheet so the OS picker and
						// the ProgressOverlay aren't buried under it.
						closeSheet();
						runMediaImport(importAndPlaceOverlay);
					}}
				/>
			)}

			{activeSheet === "effects" && selectedRef && visualElement && (
				<EffectsPanel editor={editor} elementRef={selectedRef} element={visualElement} onClose={closeSheet} />
			)}

			{activeSheet === "filters" && selectedRef && visualElement && (
				<FiltersPanel editor={editor} elementRef={selectedRef} element={visualElement} onClose={closeSheet} />
			)}

			{activeSheet === "adjust" && selectedRef && visualElement && (
				<AdjustPanel editor={editor} elementRef={selectedRef} element={visualElement} onClose={closeSheet} />
			)}

			{activeSheet && VISUAL_ONLY_SHEETS.has(activeSheet) && !visualElement && (
				<PanelSelectPrompt onClose={closeSheet} />
			)}

			{/* Fixer pass: the Edit sheet had no fallback when opened with
			    nothing selected — unlike VISUAL_ONLY_SHEETS above, it rendered
			    a totally empty sheet body (reproduced live: opening Edit with
			    no selection showed no content and no prompt). The bottom
			    toolbar's Edit item is reachable at any time regardless of
			    selection (it isn't gated the way the contextual SubToolbar's
			    own "Edit" chip is, which only renders when something is
			    selected), so this state IS reachable in the real UI, not just
			    hypothetically. */}
			{activeSheet === "edit" && !(selectedRef && selectedElement) && (
				<PanelSelectPrompt onClose={closeSheet} message="Select an element on the timeline first." />
			)}

			{activeSheet === "captions" && (
				<CaptionsPanel
					editor={editor}
					onClose={closeSheet}
					onInserted={(ref) => selectElement({ editor, ref })}
					selectedCaption={
						selectedRef && selectedElement?.type === "caption"
							? { ref: selectedRef, element: selectedElement }
							: null
					}
				/>
			)}

			{activeSheet === "ratio" && (
				<PanelSheet onScrimClick={closeSheet} header={<SheetHeader onClose={closeSheet} />}>
					<p className="cc-sheet-title">Aspect ratio</p>
					<div className="cc-ratio-grid">
						{RATIO_PRESETS.map((preset) => {
							// 1.0.8: the canvas keeps its short side (setProjectAspectRatio),
							// so a preset is active when the ASPECT matches.
							const active =
								settings.canvasSize.width * preset.height === settings.canvasSize.height * preset.width ||
								(settings.canvasSize.width === preset.width && settings.canvasSize.height === preset.height);
							return (
								<button
									key={preset.label}
									type="button"
									className={cn("cc-ratio-grid__item", active && "cc-ratio-grid__item--active")}
									onClick={() => setProjectAspectRatio({ editor, ratio: { width: preset.width, height: preset.height } })}
								>
									<span
										className="cc-ratio-grid__shape"
										style={{ aspectRatio: `${preset.width} / ${preset.height}` }}
									/>
									{preset.label}
								</button>
							);
						})}
					</div>
				</PanelSheet>
			)}

			{activeSheet === "background" && (
				<PanelSheet onScrimClick={closeSheet} header={<SheetHeader onClose={closeSheet} />}>
					<p className="cc-sheet-title">Background</p>
					<div className="cc-ratio-grid">
						{BACKGROUND_PRESETS.map((color) => (
							<button
								key={color}
								type="button"
								className={cn(
									"cc-swatch",
									backgroundColor.toLowerCase() === color.toLowerCase() && "cc-swatch--active",
								)}
								style={{ background: color }}
								onClick={() => setProjectBackground({ editor, color })}
								aria-label={`Background ${color}`}
							/>
						))}
					</div>
				</PanelSheet>
			)}

			{activeSheet === "graph" && selectedRef && visualElement && (
				<KeyframeGraphSheet
					current={keyframeSegmentEasing}
					segmentLabel={keyframeSegmentLabel}
					onSelect={(easing) => {
						if (keyframeState && keyframeState.segmentTime !== null) {
							setClipKeyframeEasing({ editor, ref: selectedRef, time: keyframeState.segmentTime, easing });
						}
					}}
					onClose={closeSheet}
				/>
			)}

			{activeSheet === "export" && <ExportSheet editor={editor} onClose={closeSheet} />}
		</div>
	);
}

function PanelSelectPrompt({ onClose, message }: { onClose: () => void; message?: string }) {
	return (
		<div className="cc-sheet-scrim" onClick={onClose} aria-hidden="true">
			<p className="cc-panel-note">{message ?? "Select a text, sticker, or overlay element first."}</p>
		</div>
	);
}
