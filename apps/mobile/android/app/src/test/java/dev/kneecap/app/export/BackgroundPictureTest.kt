package dev.kneecap.app.export

import org.junit.Assert.assertEquals
import org.junit.Test
import java.nio.ByteBuffer
import java.util.Base64
import java.util.zip.CRC32
import java.util.zip.InflaterInputStream

class BackgroundPictureTest {
    @Test
    fun `the picture has the colour in each pixel`() {
        for (rgb in listOf(0x3478F6, 0xFFFFFF, 0x010203)) {
            val png = ByteBuffer.wrap(Base64.getDecoder().decode(EdlToComposition.pngOf(rgb).substringAfter("base64,")))
            assertEquals(0x89504E470D0A1A0AuL.toLong(), png.getLong())
            val chunks = mutableMapOf<String, ByteArray>()
            while (png.hasRemaining()) {
                val typed = ByteArray(png.getInt() + 4).also { png.get(it) }
                assertEquals(CRC32().apply { update(typed) }.value.toInt(), png.getInt())
                chunks[String(typed, 0, 4)] = typed.copyOfRange(4, typed.size)
            }
            assertEquals(listOf("IHDR", "IDAT", "IEND"), chunks.keys.toList())
            // 2 x 2, 8 bits, red, green and blue.
            assertEquals(listOf<Byte>(0, 0, 0, 2, 0, 0, 0, 2, 8, 2, 0, 0, 0), chunks.getValue("IHDR").toList())
            val pixel = listOf(rgb shr 16, rgb shr 8, rgb).map { it.toByte() }
            val row = listOf<Byte>(0) + pixel + pixel
            assertEquals(row + row, InflaterInputStream(chunks.getValue("IDAT").inputStream()).readBytes().toList())
        }
    }
}
