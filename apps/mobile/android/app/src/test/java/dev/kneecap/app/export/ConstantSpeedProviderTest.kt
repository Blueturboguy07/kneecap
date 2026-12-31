package dev.kneecap.app.export

import androidx.media3.common.util.SpeedProviderUtil
import org.junit.Assert.assertEquals
import org.junit.Test

class ConstantSpeedProviderTest {
    /** media3 makes this table when an export starts. It failed, and no project with a changed speed could be saved. */
    @Test
    fun `media3 can make its table of times`() {
        assertEquals(2_000_000L, SpeedProviderUtil.SpeedProviderMapper(ConstantSpeedProvider(2f)).getAdjustedTimeUs(4_000_000L))
        assertEquals(8_000_000L, SpeedProviderUtil.SpeedProviderMapper(ConstantSpeedProvider(0.5f)).getAdjustedTimeUs(4_000_000L))
    }
}
