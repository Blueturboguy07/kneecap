package dev.kneecap.app.export

import dev.kneecap.app.edl.Edl
import dev.kneecap.app.edl.EdlClip
import dev.kneecap.app.edl.EdlMeta
import dev.kneecap.app.edl.EdlOutput
import dev.kneecap.app.edl.EdlOverlay
import dev.kneecap.app.edl.EdlOverlayKind
import dev.kneecap.app.edl.EdlRational
import dev.kneecap.app.edl.EdlTrack
import dev.kneecap.app.edl.EdlTrackKind
import dev.kneecap.app.edl.EdlTrackType
import dev.kneecap.app.edl.EdlTransform
import dev.kneecap.app.edl.EdlTransition
import org.junit.Assert.assertEquals
import org.junit.Assert.assertSame
import org.junit.Test

/** Up to 1.0.21 the Android film with fades had the full length of the row: it was longer than the preview, and the first
 *  part of each clip after a fade came two times. The numbers are the ones that the preview has for the same project. */
class FilmTimesTest {
    private val tps = 120_000L
    private fun ticks(seconds: Double): Long = Math.round(seconds * tps)

    private fun clip(id: String, kind: String, start: Double, length: Double) = EdlClip(
        clipId = id,
        kind = kind,
        assetId = null,
        name = id,
        startTicks = ticks(start),
        durationTicks = ticks(length),
        sourceStartTicks = 0L,
        sourceEndTicks = ticks(length),
        speed = EdlRational(1L, 1L),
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

    private fun track(kind: EdlTrackKind, type: EdlTrackType, vararg clips: EdlClip) =
        EdlTrack("$kind", kind, type, "$kind", null, muted = false, hidden = false, clips = clips.toList())

    /** Four photos of 3 s with a text on each, a song below everything and a sound on the last photo. */
    private fun project(vararg fades: Pair<String, Double>) = Edl(
        meta = EdlMeta(1, "test", tps, EdlRational(30L, 1L), 1080, 1920, "p", "p", "s", "s", ticks(12.0)),
        assets = emptyList(),
        tracks = listOf(
            track(EdlTrackKind.MAIN, EdlTrackType.VIDEO, *listOf("a", "b", "c", "d").mapIndexed { i, id -> clip(id, "image", i * 3.0, 3.0) }.toTypedArray()),
            track(EdlTrackKind.OVERLAY, EdlTrackType.TEXT, *(0..3).map { clip("text $it", "text", it * 3.0, 3.0) }.toTypedArray()),
            track(EdlTrackKind.AUDIO, EdlTrackType.AUDIO, clip("song", "audio", 0.0, 10.0), clip("sound", "audio", 10.0, 1.0)),
        ),
        transitions = fades.map { (after, seconds) -> EdlTransition("after $after", after, "cross_fade", ticks(seconds)) },
        overlays = (0..3).map { EdlOverlay("text $it", EdlOverlayKind.TEXT, "OVERLAY", "text $it", 1, ticks(it * 3.0), ticks(3.0)) },
        output = EdlOutput("mp4", "h264", "aac", 1, EdlRational(30L, 1L), 1080, 1920, includeAudio = true),
    )

    private fun starts(edl: Edl) = edl.tracks.map { track -> track.clips.map { it.startTicks.toDouble() / tps } }

    @Test
    fun `each fade pulls the next clip and its text and sound earlier, and the film is shorter`() {
        val film = FilmTimes.of(project("a" to 0.5, "b" to 1.0, "c" to 0.5))
        assertEquals(listOf(listOf(0.0, 2.5, 4.5, 7.0), listOf(0.0, 2.5, 4.5, 7.0), listOf(0.0, 8.0)), starts(film))
        assertEquals(listOf(0.0, 2.5, 4.5, 7.0), film.overlays.map { it.startTicks.toDouble() / tps })
        assertEquals(ticks(10.0), timelineEndTicks(film))
        assertEquals(ticks(10.0), film.meta.durationTicks)
        // The song still plays when the sound starts: each of the two has its own sequence.
        assertEquals(listOf(listOf("song"), listOf("sound")), FilmTimes.lanes(film.tracks.last().clips).map { lane -> lane.map { it.clipId } })
        assertEquals(listOf(listOf("a", "c"), listOf("b", "d")), FilmTimes.lanes(film.tracks.first().clips).map { lane -> lane.map { it.clipId } })
    }

    @Test
    fun `a fade takes at most half of the shorter clip, and only one fade moves only what comes after it`() {
        val film = FilmTimes.of(project("b" to 9.0))
        val overlap = ticks(1.5) - 1
        assertEquals(overlap, film.transitions.single().durationTicks)
        assertEquals(listOf(0L, ticks(3.0), ticks(6.0) - overlap, ticks(9.0) - overlap), film.tracks.first().clips.map { it.startTicks })
    }

    /** "Slide" and "Zoom" of the sheet: the preview and the iPhone show each kind as a fade. */
    @Test
    fun `another kind of transition has the times of a fade`() {
        val edl = project("a" to 0.5, "b" to 1.0)
        val film = FilmTimes.of(edl.copy(transitions = edl.transitions.zip(listOf("slide", "zoom")) { it, kind -> it.copy(kind = kind) }))
        assertEquals(starts(FilmTimes.of(edl)), starts(film))
        assertEquals(ticks(10.5), timelineEndTicks(film))
    }

    @Test
    fun `a project without a fade does not change`() {
        val edl = project()
        assertSame(edl, FilmTimes.of(edl))
        assertEquals(1, FilmTimes.lanes(edl.tracks.first().clips).size)
    }
}
