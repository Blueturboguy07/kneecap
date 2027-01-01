package dev.kneecap.app.export

import org.junit.Assert.assertEquals
import org.junit.Test
import java.io.File
import java.nio.file.Files

class ExportFilesTest {
    @Test
    fun `the newest two films stay`() {
        val folder = Files.createTempDirectory("exports").toFile()
        try {
            for ((name, age) in listOf("a" to 4, "b" to 1, "c" to 3, "d" to 2)) {
                File(folder, "$name.mp4").apply { writeText(name); setLastModified(1_700_000_000_000L - age * 60_000L) }
            }
            removeOldExports(folder)
            assertEquals(listOf("b.mp4", "d.mp4"), folder.list()!!.sorted())
            removeOldExports(File(folder, "missing"))
        } finally {
            folder.deleteRecursively()
        }
    }
}
