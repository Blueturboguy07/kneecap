/**
 * The bug button and the page "Report a Bug" (publik-report.js, the module of publik).
 *
 * The page sends the report itself: the text, the pictures and the email of the person, and the lines under
 * "Also sent". These lines hold only the version, the phone, the fixed page names below and the error texts
 * that the app showed. Names of projects, videos and files never go into a report: give note() no such text.
 */
import "./publik-report.js";
import type { PublikHost } from "@kneecap/native-bridge/publik-host";
import { APP_VERSION, readCredential } from "./publik";

export type ReportPage = "Sign in" | "First start" | "Projects" | "Settings" | "Licenses" | "Editor" | "Error page";

/** The native first-run screen covers the app until this is true (main.ts). */
export const phone = { firstRunOver: false };

const visited: ReportPage[] = [];
/** The person sees this page now. */
export function visit(page: ReportPage): void {
	visited.push(page);
}

PublikReport.mount({
	target: null, // only the settings: each page has its own button
	app: "publik kneecap",
	version: APP_VERSION,
	key: async () => (await readCredential())?.key ?? null,
	pages: () => visited,
	// The tokens of @kneecap/mobile-ui, written out: the gate shows before they load.
	colors: { bg: "#000000", surface: "#262626", text: "#f5f5f5", muted: "#a3a2a8", line: "#4a4a4a", warn: "#ff9c9c" },
});

/** The menu of the app's icon and the native screens open the page through the phone. */
export function connectReport(host: PublikHost): void {
	host.onReport(PublikReport.openReport);
	host.launch().then(
		({ system, appVersion }) =>
			PublikReport.mount({ target: null, ...(system && { os: system }), ...(appVersion && { version: appVersion }) }),
		() => {},
	);
}

/** Opens the page. Resolves when it is closed. */
export function reportUntilClosed(): Promise<void> {
	PublikReport.openReport();
	return new Promise((resolve) => {
		const look = new MutationObserver(() => {
			if (document.querySelector("publik-report[page]")) return;
			look.disconnect();
			resolve();
		});
		look.observe(document.body, { childList: true });
	});
}
