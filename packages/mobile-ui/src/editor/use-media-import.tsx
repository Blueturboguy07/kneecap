import { useState, type ReactNode } from "react";
import type { NativeImportProgress } from "@kneecap/editor-core";
import { ProgressOverlay } from "../components/progress-overlay";
import { isMachineFileName } from "./clip-names";

/** The name of the photo or film for the person: its own name, or the kind and the time ("video (0:12)"). */
export function importedItemName({
	fileName,
	kind,
	durationMicros = 0,
}: Pick<NativeImportProgress, "fileName" | "kind" | "durationMicros">): string {
	if (!isMachineFileName(fileName)) return fileName;
	if (kind !== "video") return kind === "image" ? "photo" : "sound";
	const seconds = Math.max(1, Math.round(durationMicros / 1_000_000));
	return `video (${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")})`;
}

function progressLabel(p: NativeImportProgress): string {
	// "picking" = post-pick load/copy, which for iCloud-stored
	// originals is a real download — name it, or minutes of it
	// read as a hang.
	if (p.stage === "picking") return `Preparing media ${p.index + 1} of ${p.total}…`;
	return p.total > 1 ? `Importing ${p.index + 1} of ${p.total}…` : `Importing ${importedItemName(p)}…`;
}

/**
 * The cover over the screen while photos and films come in: from the tap that opens the picker until
 * every picked asset's native proxy transcode lands (or the picker is cancelled). Without it the seconds
 * of native transcode after picking looked like a dead button (founder's device, 2026-08-19).
 * The editor ("+", Overlay) and "New project" on the list of projects use it.
 */
export function useMediaImport(): {
	isImporting: boolean;
	cover: ReactNode;
	runImport: <T>(load: (onProgress: (progress: NativeImportProgress) => void) => Promise<T>) => Promise<T>;
} {
	const [progress, setProgress] = useState<{ percent: number; label: string; onCancel?: () => void } | null>(null);
	return {
		isImporting: progress !== null,
		cover: progress && <ProgressOverlay {...progress} />,
		runImport: async (load) => {
			// Indeterminate 0% while the OS picker is up; the picker sheet
			// covers it, and a cancelled pick clears it in `finally`.
			setProgress({ percent: 0, label: "Choosing media…" });
			try {
				return await load((p) => {
					const percent = Math.round(((p.index + Math.min(1, Math.max(0, p.fraction))) / Math.max(1, p.total)) * 100);
					const { cancel } = p;
					setProgress({
						percent,
						label: progressLabel(p),
						onCancel: cancel && (() => {
							setProgress({ percent, label: "Stopping…" });
							cancel();
						}),
					});
				});
			} finally {
				setProgress(null);
			}
		},
	};
}
