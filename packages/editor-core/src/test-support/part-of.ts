/** Gives a test the part of a big value that it needs, under the full type.
 *  The one place where a test goes around the types. */
export function partOf<T>(part: unknown): T;
export function partOf(part: unknown): unknown {
	return part;
}
