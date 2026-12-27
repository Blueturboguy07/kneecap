/** The error texts that the editor shows also go to the host app (kneecap: into a bug report). */
let listener: ((text: string) => void) | null = null;

export function onShownError(next: (text: string) => void): void {
	listener = next;
}

/** The text of an error that a panel shows now. */
export function shownError(error: unknown): string {
	const text = error instanceof Error ? error.message : String(error);
	listener?.(text);
	return text;
}
