import { useEffect, useRef } from "react";
import { visit, type ReportPage } from "./report";

/** The round bug button in the header of a page. `page`: the name of the page in a report. */
export function BugButton({ page }: { page: ReportPage }) {
	const place = useRef<HTMLSpanElement>(null);
	useEffect(() => {
		visit(page);
		return PublikReport.mount({ target: place.current });
	}, [page]);
	return <span ref={place} className="kc-bug" />;
}
