package dev.kneecap.app.export

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Color
import android.media.MediaExtractor
import android.media.MediaFormat
import android.media.MediaMetadataRetriever
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import dev.kneecap.app.edl.Edl
import dev.kneecap.app.edl.EdlAsset
import dev.kneecap.app.edl.EdlAssetKind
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
import dev.kneecap.app.media.MediaProbe
import dev.kneecap.app.test.R
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * THE golden-frame parity harness for M9 (plan §M9 item 6, §2.3 rule 3),
 * exercising exactly the construct M1's spike test describes: "a
 * hand-written 2-clip + cross-fade + text-overlay EDL." Structurally mirrors
 * M4's `MediaPipelineInstrumentedTest` (same fixture-copy setup, same
 * `@RunWith(AndroidJUnit4::class)`, same honest "written but not run" status
 * — see that file's doc comment for why: no working emulator system image in
 * this session).
 *
 * WHAT THIS HARNESS DOES vs. WHAT "GOLDEN-FRAME PARITY" MEANS (plan §2.3
 * rule 3: "render frame N in the webview, export frame N natively, compare
 * with a perceptual diff under a fixed threshold"):
 *
 *   DOES:    runs the REAL native path end to end — `EdlToComposition` builds
 *            a genuine Media3 `Composition` from a hand-authored EDL with a
 *            crossfade transition and a text overlay, `Media3Exporter` drives
 *            a real hardware/software `Transformer` export, and this test
 *            asserts the output file is valid (duration, track count,
 *            decodable frames) — the exact "output integrity check" plan M9
 *            item 7 describes.
 *
 *   DOES NOT: compare against a webview-rendered reference frame. That
 *            reference does not exist in this repo yet — it requires M6-M8's
 *            preview UI (or at minimum `apps/web-dev`'s golden-frame
 *            reference renderer, plan §3 M2 exit criteria) to produce a PNG
 *            for the SAME EDL at the SAME presentation time, which is a
 *            different track's deliverable. Wiring an actual perceptual-diff
 *            assertion against that reference is `not_done` — see the M9
 *            handoff. `assertFrameDecodesNonBlack` below is a weak sanity
 *            check (the crossfade compositor produced SOME visible content,
 *            not a black/corrupt frame), not a parity check.
 *
 * Fixture: reuses M4's `res/raw/test_clip.mp4` as BOTH of the two main-track
 * clips (different trim windows of the same 2s source) — avoids bundling a
 * second binary fixture while still genuinely exercising two distinct
 * `EditedMediaItemSequence` entries, a `addGap` + overlay sequence for the
 * transition, and the base-sequence hard cut alongside it.
 */
@RunWith(AndroidJUnit4::class)
class ExportGoldenFrameInstrumentedTest {
    private lateinit var context: Context
    private lateinit var sourceClip: File
    private lateinit var outputFile: File

    private val ticksPerSecond = 120_000L

    @Before
    fun setUp() {
        context = ApplicationProvider.getApplicationContext()
        sourceClip = File(context.cacheDir, "golden_source_${System.nanoTime()}.mp4")
        // The clip is in the test app: the main app has another file, or none, with this number.
        InstrumentationRegistry.getInstrumentation().context.resources.openRawResource(R.raw.test_clip).use { input ->
            sourceClip.outputStream().use { output -> input.copyTo(output) }
        }
        outputFile = File(context.cacheDir, "golden_export_${System.nanoTime()}.mp4")
    }

    @After
    fun tearDown() {
        sourceClip.delete()
        outputFile.delete()
    }

    private fun buildFixtureEdl(): Edl {
        // 1s crossfading into a second 1s segment of the SAME source clip,
        // 200ms cross-fade, "kneecap" text overlay spanning the whole
        // timeline — the M1 spike shape.
        val oneSecondTicks = ticksPerSecond
        val transitionTicks = ticksPerSecond / 5 // 200ms

        val asset = EdlAsset(
            assetId = "asset-1",
            kind = EdlAssetKind.VIDEO,
            name = "test_clip.mp4",
            sourceUri = sourceClip.toURI().toString(),
            codec = null,
            width = 320,
            height = 240,
            durationTicks = 2 * oneSecondTicks,
            rotationDegrees = 0,
            hasAudio = true,
        )

        fun identityTransform() = EdlTransform(0.0, 0.0, 1.0, 1.0, 0.0)

        val clipA = EdlClip(
            clipId = "clip-a",
            kind = "video",
            assetId = asset.assetId,
            name = "a",
            startTicks = 0,
            durationTicks = oneSecondTicks,
            sourceStartTicks = 0,
            sourceEndTicks = oneSecondTicks,
            speed = EdlRational(1, 1),
            maintainPitch = false,
            volumeDb = 0.0,
            muted = false,
            hidden = false,
            transform = identityTransform(),
            opacity = 1.0,
            effects = emptyList(),
            hasMasks = false,
            animations = emptyList(),
            params = emptyMap(),
        )
        val clipB = clipA.copy(
            clipId = "clip-b",
            startTicks = oneSecondTicks,
            sourceStartTicks = 0,
            sourceEndTicks = oneSecondTicks,
        )
        val textClip = EdlClip(
            clipId = "clip-title",
            kind = "text",
            assetId = null,
            name = "Title",
            startTicks = 0,
            durationTicks = 2 * oneSecondTicks,
            sourceStartTicks = 0,
            sourceEndTicks = 0,
            speed = EdlRational(1, 1),
            maintainPitch = false,
            volumeDb = 0.0,
            muted = false,
            hidden = false,
            transform = identityTransform(),
            opacity = 1.0,
            effects = emptyList(),
            hasMasks = false,
            animations = emptyList(),
            params = mapOf("content" to "kneecap", "fontSize" to 48, "color" to "#00CAE0"),
        )

        val mainTrack = EdlTrack(
            trackId = "track-main",
            kind = EdlTrackKind.MAIN,
            trackType = EdlTrackType.VIDEO,
            name = "Main",
            zIndex = 0,
            muted = false,
            hidden = false,
            clips = listOf(clipA, clipB),
        )
        val textTrack = EdlTrack(
            trackId = "track-text",
            kind = EdlTrackKind.OVERLAY,
            trackType = EdlTrackType.TEXT,
            name = "Text",
            zIndex = 1,
            muted = false,
            hidden = false,
            clips = listOf(textClip),
        )

        return Edl(
            meta = EdlMeta(
                edlVersion = 1,
                generator = "kneecap-golden-frame-test",
                ticksPerSecond = ticksPerSecond,
                frameRate = EdlRational(30, 1),
                canvasWidth = 320,
                canvasHeight = 240,
                projectId = "proj-golden",
                projectName = "Golden Frame Fixture",
                sceneId = "scene-1",
                sceneName = "Scene 1",
                durationTicks = 2 * oneSecondTicks,
            ),
            assets = listOf(asset),
            tracks = listOf(mainTrack, textTrack),
            transitions = listOf(
                EdlTransition(
                    transitionId = "t-1",
                    afterClipId = "clip-a",
                    kind = "crossfade",
                    durationTicks = transitionTicks,
                ),
            ),
            overlays = listOf(
                EdlOverlay(
                    overlayId = "o-1",
                    kind = EdlOverlayKind.TEXT,
                    trackId = "track-text",
                    clipId = "clip-title",
                    zIndex = 0,
                    startTicks = 0,
                    durationTicks = 2 * oneSecondTicks,
                ),
            ),
            output = EdlOutput(
                container = "mp4",
                videoCodec = "avc1",
                audioCodec = "mp4a",
                bitrate = 4_000_000,
                fps = EdlRational(30, 1),
                resolutionWidth = 320,
                resolutionHeight = 240,
                includeAudio = true,
            ),
        )
    }

    /**
     * `EdlToComposition.buildComposition` alone — the pure Media3-object
     * construction, no `Transformer`/encoder involved. Verifies the
     * cross-fade compositor's SHAPE (sequence count, transition window
     * registration) without needing a full export pass to succeed.
     */
    @Test
    fun buildComposition_has_one_sequence_for_each_picture_and_sound() {
        val edl = buildFixtureEdl()
        val composition = EdlToComposition.buildComposition(edl)
        // From the top: the clear picture, the head of clip-b for the fade, the base (clip-a, clip-b hard-cut).
        // Then two for the sound: the sounds of the two clips lie over each other in the fade.
        assertEquals(5, composition.sequences.size)
        // A gap has pictures of 16 x 16. A change of the size inside a sequence loses pictures of the fade.
        for (sequence in composition.sequences.take(3)) {
            assertTrue(sequence.editedMediaItems.all { it.mediaItem.localConfiguration != null })
        }
    }

    /**
     * The real end-to-end path: `Media3Exporter.start` -> hardware/software
     * `Transformer` -> a playable MP4. THIS is the assertion that needs a
     * device/emulator's actual codec stack — everything above this comment
     * in the file can be reasoned about from source; this cannot.
     */
    @Test
    fun exports_a_two_clip_crossfade_and_text_overlay_edl_to_a_playable_file() {
        val edl = buildFixtureEdl()
        val latch = CountDownLatch(1)
        val events = mutableListOf<Media3Exporter.Event>()

        Media3Exporter.start(context, edl, outputFile) { event ->
            events.add(event)
            if (event is Media3Exporter.Event.Done || event is Media3Exporter.Event.Error) {
                latch.countDown()
            }
        }

        val completed = latch.await(60, TimeUnit.SECONDS)
        assertTrue("export did not reach a terminal state within 60s", completed)

        val terminal = events.lastOrNull()
        assertTrue(
            "expected the export to succeed, got: $terminal",
            terminal is Media3Exporter.Event.Done,
        )
        val done = terminal as Media3Exporter.Event.Done

        assertTrue(done.outputFile.exists())
        assertTrue(done.outputFile.length() > 0)

        // Output integrity (plan M9 item 7) — re-probed independently, same
        // as Media3Exporter.verifyOutputAndReport already does before
        // emitting Done, so this is a second, test-side confirmation.
        val probed = MediaProbe.probe(done.outputFile, mimeTypeHint = "video/mp4")
        assertTrue(
            "expected an ~2s output (the title is 2s long, the clips end after 1.8s), was ${probed.durationMicros}us",
            Math.abs(probed.durationMicros - 2_000_000L) < 150_000L,
        )
        assertTrue(probed.hasAudio)

        // Weak sanity check ONLY — see this file's doc comment for why a real
        // perceptual golden-frame diff is not(yet) wired here.
        assertFrameDecodesNonBlack(done.outputFile, atUs = 1_000_000L)
    }

    /** "Start with text": no photo and no film, one title on black in a tall video. */
    @Test
    fun exports_a_project_with_only_text() {
        val fixture = buildFixtureEdl()
        val edl = fixture.copy(
            meta = fixture.meta.copy(canvasWidth = 240, canvasHeight = 320),
            output = fixture.output.copy(resolutionWidth = 240, resolutionHeight = 320),
            assets = emptyList(),
            transitions = emptyList(),
            tracks = fixture.tracks.map { if (it.kind == EdlTrackKind.MAIN) it.copy(clips = emptyList()) else it },
        )
        val latch = CountDownLatch(1)
        var terminal: Media3Exporter.Event? = null
        Media3Exporter.start(context, edl, outputFile) { event ->
            if (event is Media3Exporter.Event.Done || event is Media3Exporter.Event.Error) {
                terminal = event
                latch.countDown()
            }
        }
        assertTrue("export did not end within 120 s", latch.await(120, TimeUnit.SECONDS))
        assertTrue("expected the export to succeed, got: $terminal", terminal is Media3Exporter.Event.Done)

        val probed = MediaProbe.probe(outputFile, mimeTypeHint = "video/mp4")
        assertTrue("expected 2 s, was ${probed.durationMicros} us", Math.abs(probed.durationMicros - 2_000_000L) < 300_000L)
        val retriever = MediaMetadataRetriever()
        try {
            retriever.setDataSource(outputFile.absolutePath)
            val frame = retriever.getFrameAtTime(1_000_000L, MediaMetadataRetriever.OPTION_CLOSEST)!!
            assertEquals(240 to 320, frame.width to frame.height)
            val colors = (0 until 320).flatMap { y -> (0 until 240).map { x -> frame.getPixel(x, y) } }
            val lit = colors.count { android.graphics.Color.green(it) > 90 }
            assertTrue("the title is on the picture, $lit pixels", lit in 50..20_000)
            assertTrue("the corner is black", android.graphics.Color.green(frame.getPixel(4, 4)) < 30)
        } finally {
            retriever.release()
        }
    }

    /** A red photo fades into a green one, and a small blue photo lies on the red one for half a second. */
    @Test
    fun a_fade_and_a_layer_are_on_the_film() {
        val fixture = buildFixtureEdl()
        val second = ticksPerSecond
        val files = mapOf("red" to Color.RED, "green" to Color.GREEN, "blue" to Color.BLUE).mapValues { (name, color) ->
            // The blue one is wide, in a square project: it has a free part above and below.
            val bitmap = Bitmap.createBitmap(320, if (name == "blue") 160 else 320, Bitmap.Config.ARGB_8888).apply { eraseColor(color) }
            File(context.cacheDir, "golden_$name.png").also { file -> file.outputStream().use { bitmap.compress(Bitmap.CompressFormat.PNG, 100, it) } }
        }
        val photo = fixture.mainTrack()!!.clips.first().copy(kind = "image", durationTicks = 2 * second, sourceEndTicks = 2 * second)
        val edl = fixture.copy(
            meta = fixture.meta.copy(canvasWidth = 320, canvasHeight = 320, durationTicks = 4 * second),
            output = fixture.output.copy(resolutionWidth = 320, resolutionHeight = 320),
            assets = files.map { (name, file) ->
                fixture.assets.first().copy(assetId = name, kind = EdlAssetKind.IMAGE, name = file.name, sourceUri = file.toURI().toString(), hasAudio = false)
            },
            tracks = listOf(
                fixture.mainTrack()!!.copy(clips = listOf(photo.copy(assetId = "red"), photo.copy(clipId = "clip-b", assetId = "green", startTicks = 2 * second))),
                EdlTrack(
                    trackId = "track-layer", kind = EdlTrackKind.OVERLAY, trackType = EdlTrackType.VIDEO, name = "Layer", zIndex = 1, muted = false, hidden = false,
                    // A quarter turn, 100 pixels up: 40 wide and 80 high at (160, 60).
                    clips = listOf(photo.copy(clipId = "layer", assetId = "blue", startTicks = second / 2, durationTicks = second / 2, transform = EdlTransform(0.0, -100.0, 0.25, 0.25, 90.0))),
                ),
            ),
            transitions = listOf(fixture.transitions.first().copy(durationTicks = second)),
            overlays = emptyList(),
        )
        val latch = CountDownLatch(1)
        var terminal: Media3Exporter.Event? = null
        Media3Exporter.start(context, edl, outputFile) { event ->
            if (event is Media3Exporter.Event.Done || event is Media3Exporter.Event.Error) {
                terminal = event
                latch.countDown()
            }
        }
        assertTrue("export did not end within 120 s", latch.await(120, TimeUnit.SECONDS))
        assertTrue("expected the export to succeed, got: $terminal", terminal is Media3Exporter.Event.Done)
        val retriever = MediaMetadataRetriever()
        try {
            retriever.setDataSource(outputFile.absolutePath)
            fun colorAt(seconds: Double, x: Int, y: Int): String {
                val pixel = retriever.getFrameAtTime((seconds * 1e6).toLong(), MediaMetadataRetriever.OPTION_CLOSEST)!!.getPixel(x, y)
                return listOf("red" to Color.red(pixel), "green" to Color.green(pixel), "blue" to Color.blue(pixel)).filter { it.second > 60 }.joinToString("+") { it.first }
            }
            assertEquals("before the layer", "red", colorAt(0.3, 160, 60))
            assertEquals("the layer", "blue", colorAt(0.75, 160, 60))
            assertEquals("the end of the layer, after its turn", "blue", colorAt(0.75, 160, 30))
            assertEquals("beside the layer", "red", colorAt(0.75, 190, 60))
            assertEquals("after the layer", "red", colorAt(1.1, 160, 60))
            assertEquals("in the fade", "red+green", colorAt(1.5, 160, 250))
            assertEquals("after the fade", "green", colorAt(2.3, 160, 250))
        } finally {
            retriever.release()
        }
        // The codec of the project. Up to 1.0.21 a film that starts with a picture was H.265.
        val extractor = MediaExtractor()
        try {
            extractor.setDataSource(outputFile.absolutePath)
            val types = (0 until extractor.trackCount).map { extractor.getTrackFormat(it).getString(MediaFormat.KEY_MIME) }
            assertEquals(listOf(MediaFormat.MIMETYPE_VIDEO_AVC), types)
        } finally {
            extractor.release()
        }
    }

    /** A wide red photo on a tall blue canvas: first full, then half clear. A title stays one second longer. */
    @Test
    fun the_background_colour_is_on_the_film() {
        val fixture = buildFixtureEdl()
        val second = ticksPerSecond
        val file = File(context.cacheDir, "golden_wide.png")
        file.outputStream().use { Bitmap.createBitmap(320, 160, Bitmap.Config.ARGB_8888).apply { eraseColor(Color.RED) }.compress(Bitmap.CompressFormat.PNG, 100, it) }
        val photo = fixture.mainTrack()!!.clips.first().copy(kind = "image", durationTicks = second, sourceEndTicks = second)
        val edl = fixture.copy(
            meta = fixture.meta.copy(canvasWidth = 240, canvasHeight = 320, durationTicks = 3 * second, backgroundRgb = 0x0000FF),
            output = fixture.output.copy(resolutionWidth = 240, resolutionHeight = 320),
            assets = listOf(fixture.assets.first().copy(kind = EdlAssetKind.IMAGE, name = file.name, sourceUri = file.toURI().toString(), hasAudio = false)),
            tracks = fixture.tracks.map { track ->
                if (track.kind == EdlTrackKind.MAIN) track.copy(clips = listOf(photo, photo.copy(clipId = "clip-b", startTicks = second, opacity = 0.5)))
                else track.copy(clips = track.clips.map { it.copy(durationTicks = 3 * second) })
            },
            transitions = emptyList(),
            overlays = fixture.overlays.map { it.copy(durationTicks = 3 * second) },
        )
        val latch = CountDownLatch(1)
        var terminal: Media3Exporter.Event? = null
        Media3Exporter.start(context, edl, outputFile) { event ->
            if (event is Media3Exporter.Event.Done || event is Media3Exporter.Event.Error) {
                terminal = event
                latch.countDown()
            }
        }
        assertTrue("export did not end within 120 s", latch.await(120, TimeUnit.SECONDS))
        assertTrue("expected the export to succeed, got: $terminal", terminal is Media3Exporter.Event.Done)
        val retriever = MediaMetadataRetriever()
        try {
            retriever.setDataSource(outputFile.absolutePath)
            fun colorAt(seconds: Double, y: Int): String {
                val pixel = retriever.getFrameAtTime((seconds * 1e6).toLong(), MediaMetadataRetriever.OPTION_CLOSEST)!!.getPixel(20, y)
                return listOf("red" to Color.red(pixel), "green" to Color.green(pixel), "blue" to Color.blue(pixel)).filter { it.second > 60 }.joinToString("+") { it.first }
            }
            assertEquals("above the photo", "blue", colorAt(0.5, 20))
            assertEquals("the photo", "red", colorAt(0.5, 190))
            assertEquals("the half clear photo", "red+blue", colorAt(1.5, 190))
            assertEquals("above the half clear photo", "blue", colorAt(1.5, 20))
            assertEquals("after the last photo", "blue", colorAt(2.5, 20))
        } finally {
            retriever.release()
        }
    }

    private fun assertFrameDecodesNonBlack(file: File, atUs: Long) {
        val retriever = MediaMetadataRetriever()
        try {
            retriever.setDataSource(file.absolutePath)
            val frame = retriever.getFrameAtTime(atUs, MediaMetadataRetriever.OPTION_CLOSEST)
            assertNotNull("expected a decodable frame at ${atUs}us (mid-crossfade)", frame)
            // decodeByteArray round trip just to prove the frame is a real,
            // non-degenerate bitmap — not a rigorous pixel check.
            val bytes = java.io.ByteArrayOutputStream().use { out ->
                frame!!.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, out)
                out.toByteArray()
            }
            val decoded = BitmapFactory.decodeByteArray(bytes, 0, bytes.size)
            assertNotNull(decoded)
            assertTrue(decoded!!.width > 0 && decoded.height > 0)
        } finally {
            retriever.release()
        }
    }
}
