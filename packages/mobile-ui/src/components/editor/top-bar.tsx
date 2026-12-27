import { ChevronDown, X } from "lucide-react";
import { CC_ICON_STROKE } from "../../tokens";
import { ExportButton } from "../export-button";
import { cn } from "../../lib/cn";
import type { ReactNode } from "react";

interface TopBarProps {
	onClose?: () => void;
	/** The "AI UHD ▾" resolution pill — in the reference editor this is a quick export-
	 *  resolution control, so kneecap wires it to the export sheet (where
	 *  resolution/fps/quality genuinely live). */
	resolutionLabel: string;
	onOpenExportSettings?: () => void;
	onExport?: () => void;
	/** A control of the host app, directly left of the resolution pill (kneecap: the bug button). */
	extra?: ReactNode;
	className?: string;
}

/**
 * Top bar, measured from a reference capture (not kept in the repo):
 * ✕ close on the left, then a spacer, then the dark "AI UHD ▾" resolution
 * pill and the cyan Export pill. No project title, no undo/redo up here —
 * the reference editor puts undo/redo on the playback row (see playback-bar.tsx), which
 * is where this kit moved them in the same capture-driven pass.
 *
 * No search icon (App Store rule 2.1, completeness): project search is not
 * a feature, and the icon did nothing.
 */
export function TopBar({ onClose, resolutionLabel, onOpenExportSettings, onExport, extra, className }: TopBarProps) {
	return (
		<div className={cn("cc-topbar", className)}>
			<button type="button" className="cc-topbar__icon-btn" onClick={onClose} aria-label="Close project">
				<X size={24} strokeWidth={CC_ICON_STROKE} />
			</button>
			<span className="cc-topbar__spacer" />
			{extra}
			<button
				type="button"
				className="cc-topbar__resolution-pill"
				onClick={onOpenExportSettings}
				aria-label="Export settings"
			>
				{resolutionLabel}
				<ChevronDown size={14} strokeWidth={2.5} />
			</button>
			<ExportButton onClick={() => onExport?.()} />
		</div>
	);
}
