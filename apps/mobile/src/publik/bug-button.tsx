import { useEffect, useRef } from "react";
import { visit, type ReportPage } from "./report";

/** The round bug button in the header of a page. `page`: the name of the page in a report. */
export function BugButton({ page }: { page: ReportPage }) {
	const place = useRef<HTMLSpanElement>(null);
	useEffect(() => {
		visit(page);
		// An error here must not close the page: the crash screen has this button too, and would close itself without an end.
		try {
			return PublikReport.mount({ target: place.current });
		} catch (error) {
			PublikReport.note(String(error));
		}
	}, [page]);
	return <span ref={place} className="kc-bug" />;
}
