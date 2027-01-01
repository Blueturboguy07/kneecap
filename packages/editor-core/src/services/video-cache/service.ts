import {
	Input,
	ALL_FORMATS,
	CanvasSink,
	type InputVideoTrack,
	type WrappedCanvas,
} from "mediabunny";
import { createPlayableSource } from "@/media/playable-source";
import { toast } from "@/core/notifications";

/** One reading place in a film: its decoder, the frame it shows and the next. */
interface VideoSinkData {
	sink: CanvasSink;
	iterator: AsyncGenerator<WrappedCanvas, void, unknown> | null;
	currentFrame: WrappedCanvas | null;
	nextFrame: WrappedCanvas | null;
	lastTime: number;
	prefetching: boolean;
	prefetchPromise: Promise<void> | null;
	/** The time of the last request. */
	askedTime: number;
	/** Goes up with each request: an older one that still waits gives way. */
	generation: number;
	/** The requests run one after the other. */
	chain: Promise<unknown>;
}

interface OpenVideo {
	input: Input;
	track: InputVideoTrack;
	/** One for each time of the film that one picture shows, at least one. */
	places: VideoSinkData[];
}

/**
 * What one picture of the preview has asked for, by media id. One film can be
 * in a picture two times: in the row and as a layer, or as two parts with a
 * fade between them. Each time of the film then needs its own reading place.
 * With one place the later request won, and the row showed the time of the
 * layer.
 */
export type PictureRequests = Map<
	string,
	Array<{
		place: VideoSinkData;
		time: number;
		frame: Promise<WrappedCanvas | null>;
	}>
>;

export class VideoCache {
	private videos = new Map<string, OpenVideo>();
	private initPromises = new Map<string, Promise<void>>();
	/** mediaId → error message. A sink that failed to open stays failed
	 *  until the media is cleared: without this, the render loop re-parses
	 *  the same broken source on EVERY advancing frame (the exact churn
	 *  that made a stubbed native import read as "playback totally broken"
	 *  on the founder's iPhone, 2026-08-19). */
	private failedSinks = new Map<string, string>();

	async getFrameAt({
		mediaId,
		file,
		url = null,
		time,
		requests,
	}: {
		mediaId: string;
		file: File;
		url?: string | null;
		time: number;
		requests: PictureRequests;
	}): Promise<WrappedCanvas | null> {
		if (this.failedSinks.has(mediaId)) return null;

		try {
			await this.ensureSink({ mediaId, file, url });
		} catch {
			// Already recorded in failedSinks + toasted by initializeSink; a
			// broken clip must degrade to an empty layer, not take the whole
			// frame (and every OTHER layer in it) down with a rejected render.
			return null;
		}

		const video = this.videos.get(mediaId);
		if (!video) return null;

		const earlier = requests.get(mediaId) ?? [];
		requests.set(mediaId, earlier);
		// A clip and its own blurred background show the same frame.
		const same = earlier.find((request) => request.time === time);
		if (same) return same.frame;

		const place = this.choosePlace({
			video,
			taken: earlier.map((request) => request.place),
			time,
		});
		const frame = this.requestFrame({ sinkData: place, time });
		earlier.push({ place, time, frame });
		return frame;
	}

	/** Closes the reading places that this picture did not use. One place of
	 *  each film stays open. */
	closeUnusedPlaces({ requests }: { requests: PictureRequests }): void {
		for (const [mediaId, video] of this.videos) {
			if (video.places.length < 2) continue;
			const used = (requests.get(mediaId) ?? []).map(({ place }) => place);
			const kept = video.places.filter((place) => used.includes(place));
			if (kept.length === 0) kept.push(video.places[0]);
			for (const place of video.places) {
				if (!kept.includes(place)) void this.closePlace({ place });
			}
			video.places = kept;
		}
	}

	/** The free place that is nearest to this time, else a new one. */
	private choosePlace({
		video,
		taken,
		time,
	}: {
		video: OpenVideo;
		taken: VideoSinkData[];
		time: number;
	}): VideoSinkData {
		const free = video.places.filter((place) => !taken.includes(place));
		if (free.length > 0) {
			return free.reduce((best, place) =>
				Math.abs(place.askedTime - time) < Math.abs(best.askedTime - time)
					? place
					: best,
			);
		}
		const place = openPlace({ track: video.track });
		video.places.push(place);
		return place;
	}

	/** Waits for the work that runs on this place, then closes its decoder. */
	private async closePlace({ place }: { place: VideoSinkData }): Promise<void> {
		try {
			await place.chain;
			await place.prefetchPromise;
			await place.iterator?.return();
		} catch (error) {
			console.warn("Could not close a place in a film:", error);
		}
		place.iterator = null;
	}

	private requestFrame({
		sinkData,
		time,
	}: {
		sinkData: VideoSinkData;
		time: number;
	}): Promise<WrappedCanvas | null> {
		sinkData.askedTime = time;
		sinkData.generation += 1;
		const { generation } = sinkData;

		const current = sinkData.chain.then(() => {
			if (sinkData.generation !== generation) {
				return sinkData.currentFrame ?? null;
			}
			return this.resolveFrame({ sinkData, time });
		});
		sinkData.chain = current.catch(() => {});
		return current;
	}

	private async resolveFrame({
		sinkData,
		time,
	}: {
		sinkData: VideoSinkData;
		time: number;
	}): Promise<WrappedCanvas | null> {
		if (sinkData.nextFrame && sinkData.nextFrame.timestamp <= time) {
			sinkData.currentFrame = sinkData.nextFrame;
			sinkData.nextFrame = null;
			this.startPrefetch({ sinkData });
		}

		if (
			sinkData.currentFrame &&
			this.isFrameValid({ frame: sinkData.currentFrame, time })
		) {
			if (!sinkData.nextFrame && !sinkData.prefetching) {
				this.startPrefetch({ sinkData });
			}
			return sinkData.currentFrame;
		}

		if (
			sinkData.iterator &&
			sinkData.currentFrame &&
			time >= sinkData.lastTime &&
			time < sinkData.lastTime + 2.0
		) {
			const frame = await this.iterateToTime({ sinkData, targetTime: time });
			if (frame) {
				if (!sinkData.nextFrame && !sinkData.prefetching) {
					this.startPrefetch({ sinkData });
				}
				return frame;
			}
		}

		const frame = await this.seekToTime({ sinkData, time });
		if (frame && !sinkData.nextFrame && !sinkData.prefetching) {
			this.startPrefetch({ sinkData });
		}
		return frame;
	}

	private isFrameValid({
		frame,
		time,
	}: {
		frame: WrappedCanvas;
		time: number;
	}): boolean {
		return time >= frame.timestamp && time < frame.timestamp + frame.duration;
	}
	private async iterateToTime({
		sinkData,
		targetTime,
	}: {
		sinkData: VideoSinkData;
		targetTime: number;
	}): Promise<WrappedCanvas | null> {
		if (!sinkData.iterator) return null;

		try {
			while (true) {
				// Wait for any pending prefetch to finish before touching iterator
				if (sinkData.prefetching && sinkData.prefetchPromise) {
					await sinkData.prefetchPromise;
				}

				// Check if the nextFrame (which might have just arrived) is what we need
				if (
					sinkData.nextFrame &&
					sinkData.nextFrame.timestamp <= targetTime + 0.05 // Tolerance
				) {
					sinkData.currentFrame = sinkData.nextFrame;
					sinkData.nextFrame = null;
				} else {
					const { value: frame, done } = await sinkData.iterator.next();

					if (done || !frame) break;

					sinkData.currentFrame = frame;
				}

				const frame = sinkData.currentFrame;
				if (!frame) break;

				sinkData.lastTime = frame.timestamp;

				if (this.isFrameValid({ frame, time: targetTime })) {
					return frame;
				}

				if (frame.timestamp > targetTime + 1.0) break;
			}
		} catch (error) {
			console.warn("Iterator failed, will restart:", error);
			sinkData.iterator = null;
		}

		return null;
	}
	private async seekToTime({
		sinkData,
		time,
	}: {
		sinkData: VideoSinkData;
		time: number;
	}): Promise<WrappedCanvas | null> {
		try {
			if (sinkData.prefetching && sinkData.prefetchPromise) {
				await sinkData.prefetchPromise;
			}

			if (sinkData.iterator) {
				await sinkData.iterator.return();
				sinkData.iterator = null;
			}

			sinkData.nextFrame = null;
			sinkData.iterator = sinkData.sink.canvases(time);
			sinkData.lastTime = time;

			// Fetch current frame
			const { value: frame } = await sinkData.iterator.next();

			if (frame) {
				sinkData.currentFrame = frame;
				this.startPrefetch({ sinkData });
				return frame;
			}
		} catch (error) {
			console.warn("Failed to seek video:", error);
		}

		return null;
	}

	private startPrefetch({ sinkData }: { sinkData: VideoSinkData }): void {
		if (sinkData.prefetching || !sinkData.iterator || sinkData.nextFrame) {
			return;
		}

		sinkData.prefetching = true;
		sinkData.prefetchPromise = this.prefetchNextFrame({ sinkData });
	}

	private async prefetchNextFrame({
		sinkData,
	}: {
		sinkData: VideoSinkData;
	}): Promise<void> {
		if (!sinkData.iterator) {
			sinkData.prefetching = false;
			sinkData.prefetchPromise = null;
			return;
		}

		try {
			const { value: frame, done } = await sinkData.iterator.next();

			if (done || !frame) {
				sinkData.prefetching = false;
				sinkData.prefetchPromise = null;
				return;
			}

			sinkData.nextFrame = frame;
			sinkData.prefetching = false;
			sinkData.prefetchPromise = null;
		} catch (error) {
			console.warn("Prefetch failed:", error);
			sinkData.prefetching = false;
			sinkData.prefetchPromise = null;
			sinkData.iterator = null;
		}
	}
	private async ensureSink({
		mediaId,
		file,
		url,
	}: {
		mediaId: string;
		file: File;
		url: string | null;
	}): Promise<void> {
		if (this.videos.has(mediaId)) return;

		if (this.initPromises.has(mediaId)) {
			await this.initPromises.get(mediaId);
			return;
		}

		const initPromise = this.initializeSink({ mediaId, file, url });
		this.initPromises.set(mediaId, initPromise);

		try {
			await initPromise;
		} finally {
			this.initPromises.delete(mediaId);
		}
	}
	private async initializeSink({
		mediaId,
		file,
		url,
	}: {
		mediaId: string;
		file: File;
		url: string | null;
	}): Promise<void> {
		const input = new Input({
			source: createPlayableSource({ file, url }),
			formats: ALL_FORMATS,
		});

		try {
			const videoTrack = await input.getPrimaryVideoTrack();
			if (!videoTrack) {
				throw new Error("No video track found");
			}

			const canDecode = await videoTrack.canDecode();
			if (!canDecode) {
				throw new Error("Video codec not supported for decoding");
			}

			this.videos.set(mediaId, {
				input,
				track: videoTrack,
				places: [openPlace({ track: videoTrack })],
			});
		} catch (error) {
			input.dispose();
			const message = error instanceof Error ? error.message : String(error);
			this.failedSinks.set(mediaId, message);
			// Surface it ONCE — this failure class was previously console-only
			// ("silent death" class, docs/TEST-REPORT.md) and read as a dead
			// player on device. The url/size detail is load-bearing for device
			// triage: "Load failed" alone cannot distinguish a bad URL from a
			// missing file from a stale zero-byte rehydration (2026-08-19).
			const source =
				file.size > 0 ? `file bytes (${file.size})` : `url ${url ?? "(none)"}`;
			toast.error({
				message: `Can't play "${file.name || "clip"}"`,
				description: `${message} — source: ${source}`,
			});
			console.error(
				`Failed to initialize video sink for ${mediaId} (source: ${source}):`,
				error,
			);
			throw error;
		}
	}

	clearVideo({ mediaId }: { mediaId: string }): void {
		const video = this.videos.get(mediaId);
		if (video) {
			for (const place of video.places) {
				void place.iterator?.return();
			}

			video.input.dispose();
			this.videos.delete(mediaId);
		}

		this.initPromises.delete(mediaId);
		this.failedSinks.delete(mediaId);
	}

	clearAll(): void {
		for (const [mediaId] of this.videos) {
			this.clearVideo({ mediaId });
		}
		// Failed sinks never enter this.videos — sweep them separately.
		this.failedSinks.clear();
	}

	getStats() {
		const places = Array.from(this.videos.values()).flatMap(
			(video) => video.places,
		);
		return {
			totalSinks: places.length,
			activeSinks: places.filter((place) => place.iterator).length,
			cachedFrames: places.filter((place) => place.currentFrame).length,
		};
	}
}

function openPlace({ track }: { track: InputVideoTrack }): VideoSinkData {
	return {
		sink: new CanvasSink(track, { poolSize: 3, fit: "contain" }),
		iterator: null,
		currentFrame: null,
		nextFrame: null,
		lastTime: -1,
		prefetching: false,
		prefetchPromise: null,
		askedTime: Number.NEGATIVE_INFINITY,
		generation: 0,
		chain: Promise.resolve(),
	};
}

export const videoCache = new VideoCache();
