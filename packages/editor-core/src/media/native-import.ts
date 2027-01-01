import type { Command } from "@/commands/base-command";
import { BatchCommand } from "@/commands/batch-command";
import { AddMediaAssetCommand } from "@/commands/media/add-media-asset";
import type { EditorCore } from "@/core";
import { toast } from "@/core/notifications";
import {
	relativeMediaPathFromPlaybackUrl,
	relativeMediaPathFromRawPath,
} from "@/media/native-paths";
import { importFaultText, type ImportFault } from "@/media/import-fault";
import { storageService } from "@/services/storage/service";
import type { MediaAsset, MediaType } from "@/media/types";

/**
 * kneecap M4 — wires the editor's import flow to a `NativeBridge`
 * (plan M4 key task 6: "Wire MediaManager + media/processing.ts to consume
 * native-probed metadata instead of the mediabunny Input/BlobSource probe
 * path").
 *
 * Deliberately does NOT import `@kneecap/native-bridge`: that package
 * already depends on `@kneecap/editor-core` (`capacitor-bridge.ts` imports
 * `Edl` from `./edl`), so importing it back here would make the two
 * packages circular. `NativeMediaSource` below is a small structural
 * subset of `NativeBridge` instead — the REAL bridge
 * (`(await getNativeBridge())`) satisfies it with no adapter needed
 * (TypeScript structural typing), exactly the same "host supplies a
 * resolver shaped like an interface the engine defines" pattern
 * `EdlAssetResolver` already uses (`edl/build.ts`).
 */

export interface NativeFrameRate {
	numerator: number;
	denominator: number;
}

/** Structural subset of `@kneecap/native-bridge`'s `MediaHandle`. */
export interface NativeMediaHandle {
	id: string;
	uri: string;
	kind: MediaType;
	fileName: string;
	sizeBytes: number;
	durationMicros: number;
	width: number;
	height: number;
	hasAudio: boolean;
	codec: string;
	frameRate: NativeFrameRate | null;
	/** Display rotation off the native probe — present on the real wire
	 *  handle (pickMedia supplies it); optional here because hand-built
	 *  handles (tests, autotest) may omit it. */
	rotationDegrees?: number;
}

/** Structural subset of `@kneecap/native-bridge`'s `ProxyProgress`. */
export interface NativeProxyProgress {
	assetId: string;
	stage: "queued" | "transcoding" | "done" | "error";
	fraction: number;
	proxyUri?: string;
	proxyWidth?: number;
	proxyHeight?: number;
	thumbnailUris?: string[];
	error?: string;
	/** Why it failed, when the native side knows (media/import-fault.ts). */
	reason?: string;
}

/** Structural subset of `@kneecap/native-bridge`'s `PickProgress`. */
export interface NativePickProgress {
	index: number;
	total: number;
	stage: "loading" | "loaded" | "error";
	fraction: number;
	error?: string;
	/** Why it failed, when the native side knows (media/import-fault.ts). */
	reason?: string;
}

/** Structural subset of `@kneecap/native-bridge`'s `NativeBridge`. */
export interface NativeMediaSource {
	pickMedia(opts: {
		kinds: MediaType[];
		allowMultiple: boolean;
		onProgress?: (progress: NativePickProgress) => void;
	}): Promise<NativeMediaHandle[]>;
	generateProxy(params: {
		handle: NativeMediaHandle;
		spec: { targetHeight: number; shortGop: boolean };
	}): AsyncGenerator<NativeProxyProgress>;
	/** Only where the native side can stop an import (iPhone). Without it the cover has no Cancel. */
	cancelImport?(): Promise<void>;
	removeMedia?(params: { ids: string[] }): Promise<number>;
	toPlaybackUri(nativeUri: string): string;
	/** See `@kneecap/native-bridge` `NativeBridge.getMediaRoot` — null on
	 *  web or when the native build predates the method. */
	getMediaRoot(): Promise<string | null>;
}

const MIME_BY_KIND: Record<MediaType, string> = {
	video: "video/mp4",
	audio: "audio/mp4",
	image: "image/jpeg",
};

/**
 * A zero-byte placeholder. `MediaAsset.file: File` is a pre-existing,
 * repo-wide type requirement (`services/renderer/scene-builder.ts`,
 * `media/audio.ts`, `core/managers/audio-manager.ts` all read
 * `mediaAsset.file` for preview compositing/waveform decode via
 * mediabunny's `BlobSource`) that THIS function does not — and, scoped to
 * plan M4, should not — satisfy with real bytes: doing so would mean
 * fetching the whole source file into the JS heap on import, exactly the
 * jetsam vector M4's own exit criterion forbids ("peak JS heap delta during
 * import of a 2GB source file is under 20MB").
 *
 * The render/audio pipeline handles this stub via
 * `media/playable-source.ts` (the plan §2.6 `BlobSource`-to-`UrlSource`
 * swap, closed 2026-08-19 after on-device playback surfaced the gap):
 * every decode path prefers real `file` bytes and falls back to streaming
 * `mediaAsset.url` (the proxy's playback URI below) when the file is this
 * zero-byte stub. Any NEW code that reads `mediaAsset.file` directly must
 * go through `createPlayableSource`/`readPlayableBytes` instead.
 */
function stubFile({
	fileName,
	kind,
}: {
	fileName: string;
	kind: MediaType;
}): File {
	return new File([], fileName, { type: MIME_BY_KIND[kind] });
}

/**
 * Builds the `Omit<MediaAsset, "id">` `AddMediaAssetCommand` wants, from a
 * native probe + its finished proxy. Throws if `proxy.stage !== "done"` —
 * callers (`importMediaFromNative` below) are expected to have already
 * routed `"error"` proxies to failure handling before reaching here.
 */
export function buildMediaAssetFromNativeImport({
	handle,
	proxy,
	toPlaybackUri,
	mediaRoot = null,
}: {
	handle: NativeMediaHandle;
	proxy: NativeProxyProgress;
	toPlaybackUri: (nativeUri: string) => string;
	/** Custody root from `NativeMediaSource.getMediaRoot()`; enables
	 *  container-relative persistence (media/native-paths.ts). */
	mediaRoot?: string | null;
}): Omit<MediaAsset, "id"> {
	if (proxy.stage !== "done" || !proxy.proxyUri) {
		throw new Error(
			`buildMediaAssetFromNativeImport requires a "done" proxy with a proxyUri (got stage="${proxy.stage}", asset ${handle.id})`,
		);
	}

	const fps = handle.frameRate
		? handle.frameRate.numerator / handle.frameRate.denominator
		: undefined;

	const url = toPlaybackUri(proxy.proxyUri);
	const thumbnailUrl = proxy.thumbnailUris?.[0]
		? toPlaybackUri(proxy.thumbnailUris[0])
		: undefined;

	return {
		name: handle.fileName,
		type: handle.kind,
		file: stubFile({ fileName: handle.fileName, kind: handle.kind }),
		url,
		// Prefer the proxy's OWN (downscaled) dimensions when known — that's
		// what the webview will actually be compositing against — falling
		// back to the source probe for kinds/cases with no proxy resize
		// (e.g. an image import, which has no video proxy at all).
		width: proxy.proxyWidth ?? handle.width,
		height: proxy.proxyHeight ?? handle.height,
		duration: handle.durationMicros / 1_000_000,
		fps,
		hasAudio: handle.hasAudio,
		// Only the strip's first frame — `MediaAssetData` has one
		// `thumbnailUrl` slot, not an array. The rest of `proxy.thumbnailUris`
		// (the actual filmstrip) has no storage home yet; that's M7's
		// timeline UI to build, not this import path's job to invent.
		thumbnailUrl,
		// Container-relative persistence identities (media/native-paths.ts):
		// the ONLY forms that survive an iOS app update's container-UUID
		// rotation. Absent when the native build has no getMediaRoot or the
		// file lives outside the custody root.
		nativeRelativePath: relativeMediaPathFromPlaybackUrl({
			url,
			root: mediaRoot,
		}),
		thumbnailNativeRelativePath: relativeMediaPathFromPlaybackUrl({
			url: thumbnailUrl,
			root: mediaRoot,
		}),
		// The ORIGINAL custody file — what native EXPORT reads at full
		// resolution (handle.uri is the raw sandbox path by contract). Its
		// display rotation rides along: the proxy is baked upright, but the
		// source needs the transform applied at export time.
		sourceNativeRelativePath: relativeMediaPathFromRawPath({
			path: handle.uri,
			root: mediaRoot,
		}),
		sourceRotationDegrees: readHandleRotation(handle),
		// The ORIGINAL's pixel dimensions — `width`/`height` above are the
		// proxy's. Output-quality sizing (canvas adoption → export
		// resolution) must see the real source class, or a 4K import pins
		// the whole project to the proxy's 540p (the grainy-export bug).
		sourceWidth: handle.width > 0 ? handle.width : undefined,
		sourceHeight: handle.height > 0 ? handle.height : undefined,
	};
}

/** Validates the probe's rotation into the EDL's closed union. */
function readHandleRotation(
	handle: NativeMediaHandle,
): 0 | 90 | 180 | 270 | undefined {
	const value = handle.rotationDegrees;
	return value === 90 || value === 180 || value === 270 || value === 0
		? value
		: undefined;
}

/**
 * One tick of import progress, shaped for a UI that shows a single
 * overall indicator: `index`/`total` locate the asset currently being
 * worked, `fraction` is that asset's own 0..1 progress. The "picking"
 * stage covers the post-pick load/copy — on iOS that can be a real
 * iCloud original download taking minutes (`NativePickProgress`), and
 * before it was surfaced the UI froze at 0% and read as stuck.
 */
export interface NativeImportProgress {
	index: number;
	total: number;
	fileName: string;
	/** Absent in the stage "picking": the item is not read yet. */
	kind?: MediaType;
	durationMicros?: number;
	stage: NativeProxyProgress["stage"] | "picking";
	fraction: number;
	/** The Cancel button: the import ends, and nothing of it stays. */
	cancel?: () => void;
}

/** What a pick gave. It is not in a project yet. */
export interface LoadedMedia {
	assets: Omit<MediaAsset, "id">[];
	failed: NativeImportFailure[];
	faults: ImportFault[];
	/** All items of the pick, also the ones that did not come in. */
	total: number;
	isSound: boolean;
}

export interface LoadMediaFromNativeParams {
	source: NativeMediaSource;
	kinds: MediaType[];
	allowMultiple: boolean;
	/** Plan Amendment 4 default: 540p short edge, short-GOP on. */
	proxySpec?: { targetHeight: number; shortGop: boolean };
	/**
	 * Fires as soon as the picker resolves and then on every native proxy
	 * progress event. Without a consumer the import runs seconds of native
	 * transcode with zero UI acknowledgement — the "nothing happens after I
	 * pick a video" report from the founder's device (2026-08-19).
	 */
	onProgress?: (progress: NativeImportProgress) => void;
}

export interface ImportMediaFromNativeParams extends LoadMediaFromNativeParams {
	editor: EditorCore;
	projectId: string;
	/** One message in plain words when something of the pick did not come in. The toasts below
	 *  go only to the console: no part of the app shows them (report 7f9908ca). */
	onFault?: (text: string) => void;
}

export interface NativeImportFailure {
	handle: NativeMediaHandle;
	error: string;
}

export interface ImportMediaFromNativeResult {
	imported: MediaAsset[];
	failed: NativeImportFailure[];
}

/** The message for the person when something of the pick did not come in, else null. */
export function loadedMediaFaultText({ faults, total, isSound }: LoadedMedia): string | null {
	return faults.length > 0 ? importFaultText({ faults, total, isSound }) : null;
}

/**
 * The first half of the M4 import flow: pick → (per asset) generate proxy. It needs no project: "New project"
 * makes one only when something came in. Plan M4 item 7's import-failure UX
 * (unsupported codec, proxy-generation failure) is handled per-asset — one
 * bad clip in a multi-select doesn't abort the rest, matching
 * `MediaPickerCoordinator.importOne`'s same one-bad-item-doesn't-lose-the-
 * batch policy on the native side.
 */
export async function loadMediaFromNative({
	source,
	kinds,
	allowMultiple,
	proxySpec = { targetHeight: 540, shortGop: true },
	onProgress,
}: LoadMediaFromNativeParams): Promise<LoadedMedia> {
	const loaded: LoadedMedia = {
		assets: [],
		failed: [],
		faults: [],
		total: 0,
		isSound: kinds.every((kind) => kind === "audio"),
	};
	let isCancelled = false;
	const cancel = source.cancelImport
		? () => {
				isCancelled = true;
				void source.cancelImport?.();
			}
		: undefined;
	const report = (progress: NativeImportProgress) => {
		if (!isCancelled) onProgress?.({ ...progress, cancel });
	};
	const handles = await source.pickMedia({
		kinds,
		allowMultiple,
		onProgress: (pick) => {
			if (pick.stage === "error") {
				// A dropped item must be VISIBLE — the silent version made an
				// all-failed batch (e.g. iCloud originals with no network)
				// indistinguishable from a user cancel (2026-08-19).
				loaded.faults.push(pick);
				toast.error({
					message: `Couldn't load item ${pick.index + 1} of ${pick.total}`,
					description: `${pick.error ?? "unknown error"} — if it's stored in iCloud, check your connection and try again`,
				});
				return;
			}
			report({
				index: pick.index,
				total: pick.total,
				fileName: "",
				stage: "picking",
				fraction: pick.fraction,
			});
		},
	});
	loaded.total = handles.length + loaded.faults.length;
	// Nothing to do: a cancel, or everything the user chose failed to load.
	if (handles.length === 0) return isCancelled ? { ...loaded, faults: [] } : loaded;

	// One root lookup per import batch; null (web / old native build) just
	// disables relative-path persistence, it never blocks the import.
	const mediaRoot = await source.getMediaRoot().catch(() => null);

	for (const [index, handle] of handles.entries()) {
		if (isCancelled) break;
		const item = {
			index,
			total: handles.length,
			fileName: handle.fileName,
			kind: handle.kind,
			durationMicros: handle.durationMicros,
		};
		// Announce the asset before its first native event arrives — the gap
		// between picker dismissal and the first "transcoding" event is
		// exactly where the UI used to look dead.
		report({ ...item, stage: "queued", fraction: 0 });
		let finalProxy: NativeProxyProgress | null = null;

		// Images never enter the proxy transcode: the native pipeline is a
		// VIDEO transcoder (AVFoundation / Media3), and feeding it a still
		// fails with "Cannot Open … AVErrorFailedDependenciesKey=(Duration)"
		// (founder's iPhone, 2026-08-19 — every JPEG import died). The
		// web-fallback contract already states the rule for proxy-less kinds:
		// the proxy IS the source. The still is also its own thumbnail.
		// Audio takes the same rule (round 22's Files-picker import): the
		// native pipeline is a VIDEO transcoder; for proxy-less kinds the
		// proxy IS the source.
		if (handle.kind === "image" || handle.kind === "audio") {
			finalProxy = {
				assetId: handle.id,
				stage: "done",
				fraction: 1,
				proxyUri: handle.uri,
				thumbnailUris: handle.kind === "image" ? [handle.uri] : [],
			};
			report({ ...item, stage: "done", fraction: 1 });
		}

		try {
			if (!finalProxy) {
				for await (const progress of source.generateProxy({
					handle,
					spec: proxySpec,
				})) {
					report({ ...item, stage: progress.stage, fraction: progress.fraction });
					if (progress.stage === "done" || progress.stage === "error") {
						finalProxy = progress;
					} else if (isCancelled) {
						// Cancel came before the native side had started this film.
						void source.cancelImport?.();
					}
				}
			}
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			loaded.failed.push({ handle, error: message });
			loaded.faults.push({ error: message });
			toast.error({
				message: `Couldn't process "${handle.fileName}"`,
				description: message,
			});
			continue;
		}

		if (!finalProxy || finalProxy.stage === "error") {
			const message = finalProxy?.error ?? "proxy generation produced no result";
			loaded.failed.push({ handle, error: message });
			loaded.faults.push({ error: message, reason: finalProxy?.reason });
			if (!isCancelled) {
				toast.error({
					message: `Couldn't process "${handle.fileName}"`,
					description: message,
				});
			}
			continue;
		}

		loaded.assets.push(
			buildMediaAssetFromNativeImport({
				handle,
				proxy: finalProxy,
				toPlaybackUri: source.toPlaybackUri,
				mediaRoot,
			}),
		);
	}

	// The files that no project will use: all of them after Cancel, else the ones that failed.
	const unused = isCancelled ? handles : loaded.failed.map(({ handle }) => handle);
	if (unused.length > 0) await source.removeMedia?.({ ids: unused.map(({ id }) => id) }).catch(() => 0);
	return isCancelled ? { ...loaded, assets: [], failed: [], faults: [] } : loaded;
}

/** The second half: puts what came in into the open project. */
export function addLoadedMedia({
	editor,
	projectId,
	media,
	onFault,
	place,
}: {
	editor: EditorCore;
	projectId: string;
	media: LoadedMedia;
	onFault?: (text: string) => void;
	/** The commands that put the media on the timeline: one Undo takes them back together with the media. */
	place?: (assets: MediaAsset[]) => Command[];
}): ImportMediaFromNativeResult {
	const tellFaults = () => {
		const text = loadedMediaFaultText(media);
		if (text) onFault?.(text);
	};
	const adds = media.assets.map(
		(asset) =>
			new AddMediaAssetCommand({
				projectId,
				asset,
				// The store answers after the clip shows; without a word the clip only went away again.
				onSaveFailed: (error) => {
					const isFull = storageService.isQuotaExceededError({ error });
					media.faults.push({ reason: isFull ? "space" : undefined, error: String(error) });
					tellFaults();
				},
			}),
	);
	const imported = media.assets.map((asset, index) => ({ ...asset, id: adds[index].getAssetId() }));
	if (adds.length > 0) {
		editor.command.execute({ command: new BatchCommand([...adds, ...(place?.(imported) ?? [])]) });
	}
	tellFaults();
	return { imported, failed: media.failed };
}

/** The end-to-end M4 import flow into the open project. */
export async function importMediaFromNative({
	editor,
	projectId,
	onFault,
	...params
}: ImportMediaFromNativeParams): Promise<ImportMediaFromNativeResult> {
	return addLoadedMedia({ editor, projectId, media: await loadMediaFromNative(params), onFault });
}

type RemoveMedia = (params: { ids: string[] }) => Promise<number>;

/**
 * Removes the files of imports that no project names, and answers the ids of the other files of no project.
 * `stored`: the ids of all files, asked before an import could start. So the file of an import of now is not in it.
 * `unusedBefore`: the answer at the last start of the app. Then a file goes only when two starts found no project for it.
 * Such files come from an app that stopped during an import, from a full store and from a clip that Undo took out.
 * When one project cannot be read, this fails and nothing is removed.
 */
export async function removeUnusedMedia({
	stored,
	unusedBefore = stored,
	removeMedia,
}: {
	stored: string[];
	unusedBefore?: string[];
	removeMedia: RemoveMedia;
}): Promise<string[]> {
	const inUse = await storageService.uuidsInUse();
	const unused = stored.filter((id) => !inUse.has(id.toUpperCase()));
	const before = new Set(unusedBefore);
	const ids = unused.filter((id) => before.has(id));
	if (ids.length > 0) await removeMedia({ ids });
	return unused.filter((id) => !before.has(id));
}

/**
 * Deletes projects and then their files. A file stays when another project names it: a copy of a project uses the same files.
 * When the files cannot be found or removed, the projects still go away, and a later start of the app removes the files.
 */
export async function deleteProjectsWithMedia({
	editor,
	ids,
	removeMedia,
}: {
	editor: { project: Pick<EditorCore["project"], "deleteProjects"> };
	ids: string[];
	removeMedia?: RemoveMedia;
}): Promise<void> {
	const named = removeMedia ? await storageService.uuidsInUse().catch(() => null) : null;
	await editor.project.deleteProjects({ ids });
	if (!named || !removeMedia) return;
	try {
		await removeUnusedMedia({ stored: [...named], removeMedia });
	} catch (error) {
		console.error("Could not remove the files of the deleted project:", error);
	}
}
