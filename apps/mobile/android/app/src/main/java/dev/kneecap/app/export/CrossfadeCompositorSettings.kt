package dev.kneecap.app.export

import androidx.media3.common.OverlaySettings
import androidx.media3.common.VideoCompositorSettings
import androidx.media3.common.util.Size
import androidx.media3.effect.StaticOverlaySettings

/**
 * The Media3 half of the cross-fade compositor (plan M9 risk #4). Thin by
 * design: all the actual math lives in framework-free `TransitionAlphaMath`
 * (unit-tested); this class's only job is adapting that math to the two
 * methods `androidx.media3.common.VideoCompositorSettings` requires, and
 * that adaptation cannot itself run outside a real `Transformer`/GL export
 * pass — there is no way to unit-test "does Media3 actually call
 * `getOverlaySettings` with the presentation timestamps this class assumes"
 * without hardware. See M9 handoff for exactly what is and isn't verified.
 *
 * `inputIndex` contract, set by `EdlToComposition.buildComposition`: input 0 is on
 * top. `opacityByInputIndex` has the opacity of each picture above the main row at
 * a time of the film; the main row itself is not in the list and is opaque. The
 * place, the size and the turn of a layer are in its own `EdlTransformEffect`.
 */
class CrossfadeCompositorSettings(
    private val opacityByInputIndex: List<(Long) -> Float>,
    private val outputSize: Size,
) : VideoCompositorSettings {
    override fun getOutputSize(inputSizes: MutableList<Size>): Size = outputSize

    override fun getOverlaySettings(inputIndex: Int, presentationTimeUs: Long): OverlaySettings =
        StaticOverlaySettings.Builder()
            .setAlphaScale(opacityByInputIndex.getOrNull(inputIndex)?.invoke(presentationTimeUs) ?: 1f)
            .build()
}
