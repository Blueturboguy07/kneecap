package dev.kneecap.app.export

import java.io.File

/** Removes old films from the folder of the app, where each film stayed for ever. The newest ones stay: the export
 *  sheet can still save and share its film. The same rule as `MediaSandbox.pruneOldExports` on the iPhone. */
internal fun removeOldExports(folder: File, keep: Int = 2) {
    folder.listFiles().orEmpty().sortedByDescending { it.lastModified() }.drop(keep).forEach { it.delete() }
}
