package dev.kneecap.app.export

import androidx.media3.common.C
import androidx.media3.common.Effect
import androidx.media3.common.MediaItem
import androidx.media3.common.MimeTypes
import androidx.media3.common.SpeedParameters
import androidx.media3.common.util.Size
import androidx.media3.effect.AlphaScale
import androidx.media3.effect.OverlayEffect
import androidx.media3.effect.Presentation
import androidx.media3.transformer.Composition
import com.google.common.collect.ImmutableList
import androidx.media3.transformer.EditedMediaItem
import androidx.media3.transformer.EditedMediaItemSequence
import androidx.media3.transformer.Effects
import dev.kneecap.app.edl.Edl
import dev.kneecap.app.edl.EdlAsset
import dev.kneecap.app.edl.EdlAssetKind
import dev.kneecap.app.edl.EdlClip
import dev.kneecap.app.edl.EdlOverlayKind
import dev.kneecap.app.edl.EdlRational
import dev.kneecap.app.edl.EdlTrackKind
import dev.kneecap.app.edl.EdlTrackType
import dev.kneecap.app.edl.EdlTransform
import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer
import java.util.Base64
import java.util.zip.CRC32
import java.util.zip.DeflaterOutputStream

/**
 * EDL v1 -> Media3 `Composition` (plan M9). THE deliverable of the
 * "build the cross-fade compositor first" risk item (plan risk #4,
 * `08` §8): see `TransitionAlphaMath`/`CrossfadeCompositorSettings` for the
 * mechanism this class wires up.
 *
 * Sequence-index layout of the returned `Composition` (also documented on
 * `CrossfadeCompositorSettings`):
 * media3 puts the FIRST sequence on top, and takes the times and the length
 * of the film from it. So the order is from the top to the bottom:
 *   0                    -> a clear picture as long as the film. Only when a
 *                           layer or a cross-fade follows.
 *   next..               -> one sequence per `overlay` track of `trackType`
 *                           video/graphic (PiP-style layers), or more when
 *                           its clips lie over each other (`FilmTimes.lanes`).
 *   next                 -> one sequence with all the cross-fades. Each kind of
 *                           transition is one, as in the preview and on the
 *                           iPhone. Clear pictures are between them.
 *   next                 -> base sequence: every main-track video/image clip,
 *                           hard-cut, in order. Always fully opaque. A clip
 *                           after a cross-fade starts here at the end of the
 *                           fade: the sequence above shows its first part.
 *   next                 -> the background colour of the project as long as the
 *                           film. Only when it is not black: the film is black
 *                           where nothing lies.
 *   last N                -> the audio of the main track and of each
 *                           `audio`-kind track (video removed on every item):
 *                           one sequence, or more when clips lie over each
 *                           other (`FilmTimes.lanes`).
 *
 * Text/caption overlays do NOT get their own sequence — they are collected
 * into a single composition-level `OverlayEffect` (see `EdlTextOverlay`).
 *
 * WHAT THIS CLASS DELIBERATELY REFUSES (throws `ExportUnsupportedException`
 * rather than silently degrading — plan §2.3 rule 3's "cut, don't ship
 * inconsistent"): masks, keyframes on anything but `transform.*`/`opacity`
 * (round 47 made those real — `KeyframeEvaluator`), and any non-empty
 * `EdlClip.effects` (generic filter mapping is out of scope for this pass —
 * see the M9 handoff). An asset with `sourceUri == null` is also a hard
 * error: it means M4's media-custody import never ran for that asset, which
 * is a producer bug the exporter should surface immediately, not paper over.
 */
object EdlToComposition {
    /** 2 x 2 black pixels. */
    private const val BLACK_PNG =
        "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAC0lEQVR42mNgQAYAAA4AATo1BFYAAAAASUVORK5CYII="

    /** 2 x 2 clear pixels. */
    private const val CLEAR_PNG =
        "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAC0lEQVR42mNgQAcAABIAAeRVjecAAAAASUVORK5CYII="

    /** 2 x 2 pixels of one colour (0xRRGGBB). */
    internal fun pngOf(rgb: Int): String {
        val pixel = byteArrayOf((rgb shr 16).toByte(), (rgb shr 8).toByte(), rgb.toByte())
        val row = byteArrayOf(0) + pixel + pixel
        val body = ByteArrayOutputStream()
        DeflaterOutputStream(body).use { it.write(row + row) }
        fun chunk(type: String, data: ByteArray): ByteArray {
            val typed = type.toByteArray() + data
            val crc = CRC32().apply { update(typed) }.value.toInt()
            return ByteBuffer.allocate(typed.size + 8).putInt(data.size).put(typed).putInt(crc).array()
        }
        val png = byteArrayOf(0x89.toByte(), 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A) +
            chunk("IHDR", byteArrayOf(0, 0, 0, 2, 0, 0, 0, 2, 8, 2, 0, 0, 0)) +
            chunk("IDAT", body.toByteArray()) + chunk("IEND", ByteArray(0))
        return "data:image/png;base64," + Base64.getEncoder().encodeToString(png)
    }

    /** The picture below everything: black, or the background colour of the project. */
    private fun background(edl: Edl): EdlAsset =
        if (edl.meta.backgroundRgb == 0) BLACK_ASSET else BLACK_ASSET.copy(sourceUri = pngOf(edl.meta.backgroundRgb))

    /** A project with only text or stickers has no photo or film, and media3 needs a picture below them:
     *  the background as long as the project. Any other project stays as it is. */
    internal fun withPictureBelow(edl: Edl): Edl {
        val main = edl.mainTrack() ?: return edl
        val endTicks = timelineEndTicks(edl)
        if (endTicks <= 0 || main.clips.any { it.kind == "video" || it.kind == "image" }) return edl
        return edl.copy(
            assets = edl.assets + background(edl),
            tracks = edl.tracks.map { if (it === main) it.copy(clips = listOf(blackClip(endTicks))) else it },
        )
    }

    private val BLACK_ASSET = EdlAsset(
        assetId = "black",
        kind = EdlAssetKind.IMAGE,
        name = "black",
        sourceUri = BLACK_PNG,
        codec = null,
        width = 2,
        height = 2,
        durationTicks = null,
        rotationDegrees = 0,
        hasAudio = false,
    )
    private val CLEAR_ASSET = BLACK_ASSET.copy(assetId = "clear", name = "clear", sourceUri = CLEAR_PNG)

    private fun blackClip(endTicks: Long) = EdlClip(
        clipId = "black",
        kind = "image",
        assetId = BLACK_ASSET.assetId,
        name = "black",
        startTicks = 0,
        durationTicks = endTicks,
        sourceStartTicks = 0,
        sourceEndTicks = endTicks,
        speed = EdlRational(1, 1),
        maintainPitch = false,
        volumeDb = 0.0,
        muted = false,
        hidden = false,
        transform = EdlTransform(0.0, 0.0, 1.0, 1.0, 0.0),
        opacity = 1.0,
        effects = emptyList(),
        hasMasks = false,
        animations = emptyList(),
        params = emptyMap(),
    )

    fun buildComposition(
        project: Edl,
        /** Preview-rendered text/caption images (round 37). When non-empty
         *  these REPLACE `EdlTextOverlay`, so the exported overlay layer is
         *  the editor's own drawing rather than a second implementation of
         *  it — see `PrerenderedOverlay`. */
        overlayFrames: List<PrerenderedOverlay.Frame> = emptyList(),
    ): Composition {
        val edl = FilmTimes.of(withPictureBelow(project))
        val tps = edl.meta.ticksPerSecond
        fun us(ticks: Long): Long = ticksToUs(ticks, tps)

        val mainTrack = edl.mainTrack()
            ?: throw ExportUnsupportedException("EDL has no main track")
        val mainClips = mainTrack.clips
            .filter { it.kind == "video" || it.kind == "image" }
            .sortedBy { it.startTicks }
        if (mainClips.isEmpty()) {
            throw ExportUnsupportedException("main track has no video/image clips")
        }

        // Whole frames per second; a still is emitted at the project's own
        // rate so its frames line up with the video clips around it.
        val outputFrameRate = Math.round(
            edl.output.fps.numerator.toDouble() / edl.output.fps.denominator.toDouble(),
        ).toInt().coerceAtLeast(1)

        // The project runs to the LAST thing on any track, which is routinely
        // a caption or title that outlives the final video clip. 1.0.5: taken
        // from every clip and overlay end (`timelineEndTicks`), not only from
        // `meta.durationTicks`, so a stale meta value cannot cut a tail short.
        val mainEndTicks = mainClips.maxOf { it.startTicks + it.durationTicks }
        val projectEndTicks = maxOf(timelineEndTicks(edl), mainEndTicks)
        /** The background or a clear picture in the size of the film. Not `addGap`: its pictures are 16 x 16, and media3 1.11
         *  throws away the pictures that wait for the compositor when the size changes inside a sequence
         *  (`TexturePool.ensureConfigured`). The last picture of a fade was then the clip below it: a flash. */
        fun still(asset: EdlAsset, ticks: Long) = buildEditedMediaItem(
            clip = blackClip(ticks),
            asset = asset,
            us = ::us,
            ticksPerSecond = tps,
            canvasWidth = edl.meta.canvasWidth,
            canvasHeight = edl.meta.canvasHeight,
            frameRate = outputFrameRate,
            outputWidth = edl.output.resolutionWidth,
            outputHeight = edl.output.resolutionHeight,
            removeAudio = true,
        )
        val frameTicks = tps / outputFrameRate
        // Over another colour than black a partly clear clip needs real alpha: then the compositor has its opacity.
        val coloured = edl.meta.backgroundRgb != 0
        fun opacityAt(clip: EdlClip, timeUs: Long): Float {
            val localTicks = KeyframeEvaluator.localTicks(timeUs, us(clip.startTicks), tps, clip.durationTicks)
            return KeyframeEvaluator.resolveOpacity(clip.opacity, KeyframeEvaluator.visualChannels(clip), localTicks)
                .coerceIn(0.0, 1.0).toFloat()
        }

        // The pictures above the main row, from the bottom to the top, each with its opacity at a time of the film.
        val above = mutableListOf<Pair<EditedMediaItemSequence, (Long) -> Float>>()
        /** `clips` are in the times of the film and do not lie over each other. It is clear before and after each. */
        fun addAbove(clips: List<EdlClip>, item: (EdlClip) -> EditedMediaItem, opacity: (EdlClip, Long) -> Float) {
            val sequence = EditedMediaItemSequence.Builder(setOf(C.TRACK_TYPE_VIDEO))
            var cursorTicks = 0L
            fun clearUntil(ticks: Long) {
                if (ticks - cursorTicks < frameTicks) return
                sequence.addItem(still(CLEAR_ASSET, ticks - cursorTicks))
                cursorTicks = ticks
            }
            for (clip in clips) {
                clearUntil(clip.startTicks)
                sequence.addItem(item(clip))
                cursorTicks += clip.durationTicks
            }
            // A sequence that ends keeps its last picture on the film.
            clearUntil(projectEndTicks)
            above.add(
                sequence.build() to { timeUs ->
                    clips.find { timeUs >= us(it.startTicks) && timeUs <= us(it.startTicks + it.durationTicks) - 1_000 }
                        ?.let { opacity(it, timeUs) } ?: 0f
                },
            )
        }

        // -- base sequence, hard-cut, always opaque ---------------------------
        // DECLARED track types, not inferred. media3 1.11.0 replaced the
        // (now-deprecated) experimentalSetForce{Audio,Video}Track flags with
        // this constructor, and declaring them is what lets a sequence contain
        // a leading gap, an item with no audio (a still), or an item with no
        // video (a music clip) — media3 synthesizes silence/blank frames for
        // the declared-but-absent track instead of failing. Leaving it to be
        // inferred is what produced, in order on the emulator: the gap
        // exception, then a released-audio-input crash at 54%.
        var baseSeqBuilder = EditedMediaItemSequence.Builder(setOf(C.TRACK_TYPE_VIDEO))
        val fades = FilmTimes.fades(edl)
        fun fadeInTicks(index: Int): Long = mainClips.getOrNull(index - 1)?.let { fades[it.clipId] } ?: 0L
        for ((index, clip) in mainClips.withIndex()) {
            baseSeqBuilder = baseSeqBuilder.addItem(
                buildEditedMediaItem(
                    clip = clip,
                    asset = requireAsset(edl, clip),
                    us = ::us,
                    ticksPerSecond = tps,
                    canvasWidth = edl.meta.canvasWidth,
                    canvasHeight = edl.meta.canvasHeight,
                    frameRate = outputFrameRate,
                    outputWidth = edl.output.resolutionWidth,
                    outputHeight = edl.output.resolutionHeight,
                    fadeInTicks = fadeInTicks(index),
                    applyOpacity = !coloured,
                    // Video only — the main track's audio rides its own
                    // sequence (see "audio sequences" below).
                    removeAudio = true,
                ),
            )
        }
        // The tail. Without it the video stream simply STOPS at the last
        // main clip while the overlays (and the audio) run on — an export
        // whose captions ran past the final clip lost them entirely, and the
        // file ended up with a 9s video track under a 11.9s audio track.
        if (projectEndTicks - mainEndTicks >= frameTicks) {
            baseSeqBuilder = baseSeqBuilder.addItem(still(background(edl), projectEndTicks - mainEndTicks))
        }

        // -- the cross-fades ---------------------------------------------------
        val clipsByStart = mainClips
        val heads = mutableListOf<EdlClip>()
        val windows = mutableMapOf<String, TransitionAlphaMath.Window>()
        for (transition in edl.transitions) {
            val afterIdx = clipsByStart.indexOfFirst { it.clipId == transition.afterClipId }
            if (afterIdx < 0) {
                throw ExportUnsupportedException(
                    "transition ${transition.transitionId} references unknown afterClipId ${transition.afterClipId}",
                )
            }
            val afterClip = clipsByStart[afterIdx]
            val incomingClip = clipsByStart.getOrNull(afterIdx + 1)
                ?: throw ExportUnsupportedException(
                    "transition ${transition.transitionId} is after the last main-track clip; nothing to cross-fade into",
                )
            if (transition.durationTicks <= 0 ||
                transition.durationTicks > afterClip.durationTicks ||
                transition.durationTicks > incomingClip.durationTicks
            ) {
                throw ExportUnsupportedException(
                    "transition ${transition.transitionId} durationTicks=${transition.durationTicks} " +
                        "does not fit within both adjacent clips (${afterClip.clipId}=${afterClip.durationTicks}, " +
                        "${incomingClip.clipId}=${incomingClip.durationTicks})",
                )
            }

            // The head stays a little after the fade: the base row has its first picture of this clip only later when
            // the clip is slow or cut between two pictures. Not on a clip that is partly clear: it would lie over itself.
            val restTicks = incomingClip.durationTicks - transition.durationTicks - (fades[incomingClip.clipId] ?: 0L)
            val opaque = incomingClip.opacity == 1.0 && !KeyframeEvaluator.hasOpacityAnimation(incomingClip)
            val headTicks = transition.durationTicks + if (opaque) restTicks.coerceIn(0L, tps / 4) else 0L
            heads += incomingClip.copy(
                durationTicks = headTicks,
                sourceEndTicks = incomingClip.sourceStartTicks + Math.round(headTicks * incomingClip.speed.toDouble()),
            )
            windows[incomingClip.clipId] = TransitionAlphaMath.Window(
                us(incomingClip.startTicks),
                us(afterClip.startTicks + afterClip.durationTicks),
            )
        }
        for (lane in FilmTimes.lanes(heads)) {
            addAbove(
                lane,
                item = { head ->
                    buildEditedMediaItem(
                        clip = head,
                        asset = requireAsset(edl, head),
                        us = ::us,
                        ticksPerSecond = tps,
                        canvasWidth = edl.meta.canvasWidth,
                        canvasHeight = edl.meta.canvasHeight,
                        frameRate = outputFrameRate,
                        // The same size as in the base sequence: without it the
                        // picture jumps to another size at the end of the fade.
                        outputWidth = edl.output.resolutionWidth,
                        outputHeight = edl.output.resolutionHeight,
                        // The sound of both clips is in the audio sequences below.
                        removeAudio = true,
                        applyOpacity = !coloured,
                    )
                },
                opacity = { head, timeUs ->
                    TransitionAlphaMath.alphaAt(windows.getValue(head.clipId), timeUs) * if (coloured) opacityAt(head, timeUs) else 1f
                },
            )
        }

        // -- overlay video/graphic tracks (PiP-style layers) ---------
        val overlayVisualTracks = edl.tracks.filter {
            it.kind == EdlTrackKind.OVERLAY &&
                (it.trackType == EdlTrackType.VIDEO || it.trackType == EdlTrackType.GRAPHIC)
        }
        for (track in overlayVisualTracks) {
            // Stickers and graphics have no media asset: the preview-drawn
            // overlay frames carry them (1.0.7, see OverlayClips).
            for (lane in FilmTimes.lanes(track.clips.filter { OverlayClips.isPipMediaClip(it) })) {
                addAbove(
                    lane,
                    item = { clip ->
                        buildEditedMediaItem(
                            clip = clip,
                            asset = requireAsset(edl, clip),
                            us = ::us,
                            ticksPerSecond = tps,
                            canvasWidth = edl.meta.canvasWidth,
                            canvasHeight = edl.meta.canvasHeight,
                            frameRate = outputFrameRate,
                            outputWidth = edl.output.resolutionWidth,
                            outputHeight = edl.output.resolutionHeight,
                            removeAudio = true, // PiP/overlay visual layers are silent in v1.
                            // `addAbove` has the opacity: a layer lies over a picture, so it needs real alpha.
                            applyOpacity = false,
                        )
                    },
                    opacity = ::opacityAt,
                )
            }
        }

        // -- all the pictures, from the top to the bottom (see the class doc) --
        val opacities = mutableListOf<(Long) -> Float>()
        val sequences = mutableListOf<EditedMediaItemSequence>()
        if (above.isNotEmpty() || coloured) {
            val clear = buildEditedMediaItem(
                clip = blackClip(projectEndTicks),
                asset = BLACK_ASSET,
                us = ::us,
                ticksPerSecond = tps,
                canvasWidth = edl.meta.canvasWidth,
                canvasHeight = edl.meta.canvasHeight,
                frameRate = outputFrameRate,
                removeAudio = true,
            )
            sequences.add(EditedMediaItemSequence.Builder(setOf(C.TRACK_TYPE_VIDEO)).addItem(clear).build())
            opacities.add { 0f }
            for ((sequence, opacity) in above.asReversed()) {
                sequences.add(sequence)
                opacities.add(opacity)
            }
        }
        sequences.add(baseSeqBuilder.build())
        if (coloured) {
            opacities.add { timeUs ->
                mainClips.filterIndexed { i, clip -> us(clip.startTicks + fadeInTicks(i)) <= timeUs + 1_000 }
                    .lastOrNull()?.let { opacityAt(it, timeUs) } ?: 1f
            }
            sequences.add(
                EditedMediaItemSequence.Builder(setOf(C.TRACK_TYPE_VIDEO)).addItem(still(background(edl), projectEndTicks)).build(),
            )
        }

        // -- audio sequences ---------------------------------------------------
        // ALL audio — the main track's own clip audio included — travels in
        // dedicated audio-only sequences, gap-padded across the project's full
        // length. The base sequence above is video-only for a reason: a
        // sequence that declares an audio track but contains an item with no
        // audio (a still, which is normal on a main track) had its audio input
        // released the moment that item started, while the previous item's
        // renderer was still feeding it — media3 then failed the whole export
        // with a bare "Asset loader error" at exactly the video->image
        // boundary (reproduced on the emulator at ~50% of a 6s-video +
        // 6s-image timeline). Splitting audio out means every audio sequence
        // holds audio for its entire length, and silence is expressed as a gap
        // (which media3 fills), not as a silent item.
        /** The clips of one audio-only sequence: audible, in time order. */
        fun audibleClips(clips: List<EdlClip>, trackMuted: Boolean): List<EdlClip> =
            clips
                .filter { clip ->
                    !trackMuted && !clip.muted && edl.output.includeAudio &&
                        requireAsset(edl, clip).kind != EdlAssetKind.IMAGE
                }
                .sortedBy { it.startTicks }

        // The summed mix is limited by `LimitingAudioMixer` (installed on the
        // Transformer), so nothing here needs to reserve headroom.
        val audioSources = buildList {
            add(audibleClips(mainClips, mainTrack.muted))
            for (track in edl.tracks.filter { it.kind == EdlTrackKind.AUDIO }) {
                add(audibleClips(track.clips, track.muted))
            }
        }.filter { it.isNotEmpty() }

        fun addAudioSequence(audible: List<EdlClip>) {
            var seqBuilder = EditedMediaItemSequence.Builder(setOf(C.TRACK_TYPE_AUDIO))
            var cursorTicks = 0L
            for (clip in audible) {
                if (clip.startTicks > cursorTicks) {
                    seqBuilder = seqBuilder.addGap(us(clip.startTicks - cursorTicks))
                }
                seqBuilder = seqBuilder.addItem(
                    buildEditedMediaItem(
                        clip = clip,
                        asset = requireAsset(edl, clip),
                        us = ::us,
                        ticksPerSecond = tps,
                        canvasWidth = edl.meta.canvasWidth,
                        canvasHeight = edl.meta.canvasHeight,
                        frameRate = outputFrameRate,
                        outputWidth = edl.output.resolutionWidth,
                        outputHeight = edl.output.resolutionHeight,
                        removeAudio = false,
                        removeVideo = true,
                    ),
                )
                cursorTicks = clip.startTicks + clip.durationTicks
            }
            // Trailing silence: a music clip is routinely shorter than the
            // video under it, and a sequence that just ENDS is torn down while
            // the composition still runs — the same released-input failure.
            if (cursorTicks < projectEndTicks) {
                seqBuilder = seqBuilder.addGap(us(projectEndTicks - cursorTicks))
            }
            sequences.add(seqBuilder.build())
        }

        for (source in audioSources) FilmTimes.lanes(source).forEach(::addAudioSequence)

        // -- text/caption overlays: one composition-level OverlayEffect -----
        // Preview-rendered frames win when supplied; the native Spannable
        // renderer below stays as the fallback for callers that send none.
        val textOverlays: List<androidx.media3.effect.TextureOverlay> =
            if (overlayFrames.isNotEmpty()) {
                listOf(PrerenderedOverlay(overlayFrames))
            } else edl.overlays
            .filter { it.kind == EdlOverlayKind.TEXT || it.kind == EdlOverlayKind.CAPTION }
            .sortedBy { it.zIndex }
            .mapNotNull { overlay ->
                val clip = findClip(edl, overlay.trackId, overlay.clipId) ?: return@mapNotNull null
                EdlTextOverlay(
                    clip = clip,
                    startUs = us(overlay.startTicks),
                    endUs = us(overlay.startTicks + overlay.durationTicks),
                    canvasWidth = edl.meta.canvasWidth,
                    canvasHeight = edl.meta.canvasHeight,
                )
            }

        val compositionVideoEffects = mutableListOf<Effect>()
        if (edl.output.resolutionWidth > 0 && edl.output.resolutionHeight > 0) {
            compositionVideoEffects.add(
                Presentation.createForWidthAndHeight(
                    edl.output.resolutionWidth,
                    edl.output.resolutionHeight,
                    Presentation.LAYOUT_SCALE_TO_FIT,
                ),
            )
        }
        if (textOverlays.isNotEmpty()) {
            compositionVideoEffects.add(OverlayEffect(ImmutableList.copyOf(textOverlays)))
        }

        val compositorSettings = CrossfadeCompositorSettings(
            opacityByInputIndex = opacities,
            outputSize = Size(edl.output.resolutionWidth, edl.output.resolutionHeight),
        )

        // Media3 builds a SingleInputVideoGraph when there is
        // only one sequence with a picture, and that graph throws
        // "SingleInputVideoGraph does not use VideoCompositor, and therefore
        // cannot apply VideoCompositorSettings" from its constructor — so a
        // plain project with no transition and no overlay clip could never
        // export at all (caught on the emulator; the audio-only sequences
        // do not make the graph multi-input).
        val builder = Composition.Builder(sequences)
        if (opacities.isNotEmpty()) {
            builder.setVideoCompositorSettings(compositorSettings)
        }
        return builder
            .setEffects(
                Effects(
                    emptyList(),
                    compositionVideoEffects,
                ),
            )
            .build()
    }

    private fun requireAsset(edl: Edl, clip: EdlClip): EdlAsset {
        val assetId = clip.assetId
            ?: throw ExportUnsupportedException("clip ${clip.clipId} has no assetId")
        val asset = edl.assetById(assetId)
            ?: throw ExportUnsupportedException("clip ${clip.clipId} references unknown assetId $assetId")
        if (asset.sourceUri == null) {
            throw ExportUnsupportedException(
                "asset ${asset.assetId} has no sourceUri — media import (M4) has not run for this asset",
            )
        }
        return asset
    }

    private fun findClip(edl: Edl, trackId: String, clipId: String): EdlClip? =
        edl.tracks.firstOrNull { it.trackId == trackId }
            ?.clips?.firstOrNull { it.clipId == clipId }

    private fun buildEditedMediaItem(
        clip: EdlClip,
        asset: EdlAsset,
        us: (Long) -> Long,
        ticksPerSecond: Long,
        canvasWidth: Int,
        canvasHeight: Int,
        removeAudio: Boolean,
        removeVideo: Boolean = false,
        frameRate: Int = 30,
        outputWidth: Int = 0,
        outputHeight: Int = 0,
        /** The first part of the clip that a cross-fade sequence shows: this item starts after it. */
        fadeInTicks: Long = 0L,
        /** False when the compositor owns this item's opacity (a layer, or a clip over a coloured background). */
        applyOpacity: Boolean = true,
    ): EditedMediaItem {
        if (clip.hasMasks) {
            throw ExportUnsupportedException(
                "clip ${clip.clipId} has masks; masks are explicitly post-v1 for native export (plan §2.3 rule 4)",
            )
        }
        val unsupportedKeyframes = KeyframeEvaluator.unsupportedAnimationPaths(clip)
        if (unsupportedKeyframes.isNotEmpty()) {
            throw ExportUnsupportedException(
                "clip ${clip.clipId} has keyframes on ${unsupportedKeyframes.joinToString()}; native export " +
                    "supports keyframes on transform.* and opacity only (round 47)",
            )
        }
        if (clip.effects.isNotEmpty()) {
            throw ExportUnsupportedException(
                "clip ${clip.clipId} has ${clip.effects.size} filter effect(s); generic filter mapping is not " +
                    "implemented in this M9 pass (see handoff)",
            )
        }

        val sourceUri = requireNotNull(asset.sourceUri) // requireAsset() already guaranteed non-null.
        val isImage = clip.kind == "image" || asset.kind == EdlAssetKind.IMAGE
        val ownPicture = sourceUri.startsWith("data:image/png")

        val mediaItemBuilder = MediaItem.Builder().setUri(sourceUri)
        if (isImage) {
            // A still has no track of its own to decode, so media3 asks the
            // MediaItem how long to synthesize one for. Without this the image
            // asset loader reports no output track and the export dies partway
            // with "The asset loader has no audio or video track to output" —
            // reported only as a generic "Asset loader error" (this is the one
            // that survived three earlier fixes on the emulator). The
            // EditedMediaItem's own `setDurationUs` below is NOT a substitute;
            // both are required, and `setFrameRate` tells it how many frames
            // to emit across that span.
            mediaItemBuilder.setImageDurationMs(us(clip.durationTicks - fadeInTicks) / 1_000)
            // Media3 reads the kind of a picture from the end of its file name; this one has none.
            if (ownPicture) mediaItemBuilder.setMimeType(MimeTypes.IMAGE_PNG)
        } else {
            mediaItemBuilder.setClippingConfiguration(
                MediaItem.ClippingConfiguration.Builder()
                    .setStartPositionUs(us(clip.sourceStartTicks + Math.round(fadeInTicks * clip.speed.toDouble())))
                    .setEndPositionUs(us(clip.sourceEndTicks))
                    .build(),
            )
        }

        val videoEffects = mutableListOf<Effect>()
        // Each sequence is padded from 0, so this is the time of the film at keyframe-local tick 0.
        val itemStartUs = us(clip.startTicks)
        val animated = KeyframeEvaluator.hasVisualAnimations(clip)
        if (animated || !EdlTransformEffect.isIdentity(clip.transform)) {
            videoEffects.add(EdlTransformEffect(clip, canvasWidth, canvasHeight, itemStartUs, ticksPerSecond))
        }
        if (applyOpacity) {
            if (KeyframeEvaluator.hasOpacityAnimation(clip)) {
                // Round 47: per-frame opacity over the black base — see the class doc.
                videoEffects.add(AnimatedOpacityRgbMatrix(clip, itemStartUs, ticksPerSecond))
            } else if (clip.opacity != 1.0) {
                videoEffects.add(AlphaScale(clip.opacity.toFloat()))
            }
        }

        // Normalize every visual item to the export resolution HERE, per
        // item, not only through the composition-level Presentation: media3
        // pulls a trailing composition Presentation out of the effect chain to
        // size the encoder, so it runs AFTER the composition's OverlayEffect.
        // That left the preview-rendered overlays compositing onto
        // proxy-sized frames and coming out magnified and edge-cropped in the
        // exported file, while being pixel-correct in the preview. With this,
        // frames reaching the overlay stage are already at output size and the
        // overlay is a true 1:1 blit.
        if (!removeVideo && outputWidth > 0 && outputHeight > 0) {
            videoEffects.add(
                Presentation.createForWidthAndHeight(
                    outputWidth,
                    outputHeight,
                    // The background and the clear picture are square, and they fill the film.
                    if (ownPicture) Presentation.LAYOUT_STRETCH_TO_FIT else Presentation.LAYOUT_SCALE_TO_FIT,
                ),
            )
        }

        val builder = EditedMediaItem.Builder(mediaItemBuilder.build())
            .setRemoveAudio(removeAudio || !asset.hasAudio)
            .setRemoveVideo(removeVideo)
            // Per-clip volume. Parsed since M9 but never applied on Android —
            // the slider was a no-op in every Android export until now.
            .setEffects(
                Effects(
                    if (removeAudio) {
                        emptyList()
                    } else {
                        listOf(ClipGainAudioProcessor(clip.volumeDb))
                    },
                    videoEffects,
                ),
            )

        if (isImage) {
            builder.setDurationUs(us(clip.durationTicks - fadeInTicks))
            builder.setFrameRate(frameRate)
        }
        if (clip.speed.numerator != clip.speed.denominator) {
            builder.setSpeed(
                SpeedParameters(ConstantSpeedProvider(clip.speed.toDouble().toFloat()), clip.maintainPitch),
            )
        }
        return builder.build()
    }
}
