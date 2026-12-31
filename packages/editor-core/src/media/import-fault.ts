/**
 * The words for an import that failed (report 7f9908ca: the app showed nothing). The native side sends `reason`
 * when it knows the cause (iOS: ImportFault in NativeBridgePlugin+Media.swift), and a short code in `error`.
 */
export interface ImportFault {
	reason?: string;
	error?: string;
}

const REASON_WORDS: Record<string, string> = {
	space: "This phone does not have enough free space. Make some space, then try again.",
	cloud: "It is in iCloud, and this phone could not download it. Check your internet connection, then try again.",
	format: "The app cannot read this file.",
	stopped: "The app was closed or the screen was off while it worked. Keep the app open and try again.",
};
const UNKNOWN_WORDS =
	"If it is in the cloud, check your internet connection. Check also that this phone has free space. Then try again.";

/** One message for the whole pick: how much is missing, why, what to do. A cause that is not known brings its code, for a bug report. */
export function importFaultText({
	faults,
	total,
	isSound,
}: {
	faults: ImportFault[];
	total: number;
	isSound: boolean;
}): string {
	const what =
		total <= 1
			? `The ${isSound ? "sound" : "photo or video"} was not imported.`
			: `${faults.length} of ${total} items ${faults.length === 1 ? "was" : "were"} not imported.`;
	const { reason, error } = faults[0] ?? {};
	const isFull = /ENOSPC|no space left|disk full/i.test(error ?? "");
	const why = REASON_WORDS[isFull ? "space" : (reason ?? "")];
	return why ? `${what} ${why}` : `${what} ${UNKNOWN_WORDS}${error ? ` (${error.slice(0, 160)})` : ""}`;
}
