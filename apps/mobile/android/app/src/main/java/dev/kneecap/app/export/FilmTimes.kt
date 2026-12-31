package dev.kneecap.app.export

import dev.kneecap.app.edl.Edl
import dev.kneecap.app.edl.EdlClip
import dev.kneecap.app.edl.EdlTrackKind

/**
 * The project in the times of the FILM. The EDL has the times of the row, where each clip starts at the end of the one
 * before it. A fade of `d` pulls the next clip, and everything after it, `d` earlier: the two clips lie over each other
 * for `d`, and the film is `d` shorter. The same rules as the preview (`editor-core/src/timeline/transitions.ts`) and
 * the iPhone (`MainTrackPlacement.swift`): a fade takes at most half of the shorter clip, and what starts on a clip in
 * another track moves with that clip and keeps its length. No Android type here: `FilmTimesTest` runs on a plain JVM.
 */
object FilmTimes {
    /** The length of the fade after each clip that has one. Another kind of transition is a cut. */
    fun fades(edl: Edl): Map<String, Long> = edl.transitions
        .filter { TransitionAlphaMath.classify(it.kind) == TransitionAlphaMath.TransitionKind.CROSSFADE }
        .associate { it.afterClipId to it.durationTicks }

    fun of(edl: Edl): Edl {
        val main = edl.mainTrack() ?: return edl
        val row = main.clips.filter { it.kind == "video" || it.kind == "image" }.sortedBy { it.startTicks }
        val fades = fades(edl)
        if (row.isEmpty() || fades.isEmpty()) return edl

        val starts = mutableMapOf(row.first().clipId to row.first().startTicks)
        val overlaps = mutableMapOf<String, Long>()
        /** From this time of the row on, everything comes this much earlier. */
        val shifts = mutableListOf<Pair<Long, Long>>()
        for ((before, clip) in row.zipWithNext()) {
            val longest = minOf(before.durationTicks, clip.durationTicks) / 2 - 1
            val overlap = minOf(fades[before.clipId] ?: 0L, longest).coerceAtLeast(0L)
            starts[clip.clipId] = starts.getValue(before.clipId) + before.durationTicks - overlap
            if (overlap == 0L) continue
            overlaps[before.clipId] = overlap
            shifts.add(clip.startTicks to (shifts.lastOrNull()?.second ?: 0L) + overlap)
        }
        fun inFilm(ticks: Long): Long =
            (ticks - (shifts.lastOrNull { it.first <= ticks }?.second ?: 0L)).coerceAtLeast(0L)

        val film = edl.copy(
            tracks = edl.tracks.map { track ->
                track.copy(
                    clips = track.clips.map {
                        it.copy(startTicks = if (track.kind == EdlTrackKind.MAIN) starts[it.clipId] ?: it.startTicks else inFilm(it.startTicks))
                    },
                )
            },
            // A fade between two clips that are too short for one is a cut. An unknown clip stays: the export names it.
            transitions = edl.transitions
                .filter { it.afterClipId !in starts || it.afterClipId !in fades || it.afterClipId in overlaps }
                .map { it.copy(durationTicks = overlaps[it.afterClipId] ?: it.durationTicks) },
            overlays = edl.overlays.map { it.copy(startTicks = inFilm(it.startTicks)) },
            meta = edl.meta.copy(durationTicks = 0L),
        )
        return film.copy(meta = edl.meta.copy(durationTicks = timelineEndTicks(film)))
    }

    /** One sequence cannot play two clips at the same time: each clip goes into the first lane that is free at its start. */
    fun lanes(clips: List<EdlClip>): List<List<EdlClip>> {
        val lanes = mutableListOf<MutableList<EdlClip>>()
        for (clip in clips.sortedBy { it.startTicks }) {
            val free = lanes.find { lane -> lane.last().let { it.startTicks + it.durationTicks } <= clip.startTicks }
            if (free != null) free.add(clip) else lanes.add(mutableListOf(clip))
        }
        return lanes
    }
}
