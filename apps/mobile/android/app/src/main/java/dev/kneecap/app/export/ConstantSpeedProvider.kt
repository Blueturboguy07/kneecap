package dev.kneecap.app.export

import androidx.media3.common.C
import androidx.media3.common.audio.SpeedProvider

/**
 * A single constant speed for a clip's whole duration — `EdlClip.speed` is
 * one rational per clip (no speed *ramp* within a clip in v1; that's a
 * keyframed-animation feature and out of v1's effect surface, plan §2.3
 * rule 4). Media3's `SpeedProvider` interface is designed for
 * variable-rate speed ramps (`getNextSpeedChangeTimeUs`); a constant-rate
 * clip just always answers "no more changes": `TIME_UNSET`. With any other
 * time media3 asks for the speed after it, and no export starts.
 */
class ConstantSpeedProvider(private val speed: Float) : SpeedProvider {
    init {
        require(speed > 0f) { "speed must be > 0, got $speed" }
    }

    override fun getSpeed(timeUs: Long): Float = speed

    override fun getNextSpeedChangeTimeUs(timeUs: Long): Long = C.TIME_UNSET
}
