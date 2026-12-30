import { useEffect, useRef } from "react";
import { ArrowDown } from "lucide-react";
import { CC_ICON_STROKE } from "../tokens";
import { cn } from "../lib/cn";

export interface ThumbnailDef {
	id: string;
	label?: string;
	imageSrc?: string;
	/** Not yet cached locally — corpus 06 §4/04 §3.6: grid tiles in
	 *  ip_7.jpg carry a download-arrow badge for un-downloaded effects. */
	needsDownload?: boolean;
	/** Corpus 04 §3.3/3.6: gem/diamond badge marks Pro-gated presets.
	 *  kneecap has no paid tier — this prop exists so the visual language
	 *  can be reused for "bundled" vs "not-yet-bundled" or simply omitted
	 *  by a consumer that doesn't need a monetization badge at all. */
	badge?: "pro" | null;
}

interface ThumbnailGridProps {
	items: ThumbnailDef[];
	selectedId?: string | null;
	onSelect?: (id: string) => void;
	columns?: number;
	className?: string;
}

/**
 * Loads the pictures below the screen after the first ones, a few at a time, so
 * that the app does not stop. `lazy` alone loads a picture only when its tile is
 * on the screen already: the grid scrolls inside the sheet, and there many web
 * views load nothing ahead. After a fast scroll the tiles stood grey.
 */
export function loadTheRest(grid: Pick<ParentNode, "querySelectorAll">): () => void {
	const waiting = [...grid.querySelectorAll<HTMLImageElement>('img[loading="lazy"]')];
	const timer = setInterval(() => {
		for (const picture of waiting.splice(0, 8)) picture.loading = "eager";
		if (waiting.length === 0) clearInterval(timer);
	}, 50);
	return () => clearInterval(timer);
}

/**
 * Matches iphone_shots/ip_7.jpg (Effects) and ip_1.jpg (Caption styles)
 * exactly: 4-column grid, generously-rounded tiles, top-left download-arrow
 * badge, top-right Pro-gem badge, selected tile gets a light outline ring
 * (same convention corpus 04 §2.1 documents for selected timeline clips —
 * "Clip selection state: white border" — reused here for visual
 * consistency across the kit).
 */
export function ThumbnailGrid({
	items,
	selectedId,
	onSelect,
	columns = 4,
	className,
}: ThumbnailGridProps) {
	const grid = useRef<HTMLDivElement>(null);
	const firstId = items[0]?.id;
	useEffect(() => (grid.current ? loadTheRest(grid.current) : undefined), [items.length, firstId]);

	return (
		<div
			ref={grid}
			className={cn("cc-thumbgrid", className)}
			style={{ gridTemplateColumns: `repeat(${columns}, 1fr)` }}
		>
			{items.map((item) => {
				const selected = item.id === selectedId;
				return (
					<button
						key={item.id}
						type="button"
						className={cn("cc-thumb", selected && "cc-thumb--selected")}
						onClick={() => onSelect?.(item.id)}
						aria-pressed={selected}
					>
						{/* Plain <img>, deliberately: this package has no Next.js
						    dependency (it also ships to the plain-Vite apps/mobile
						    shell), so next/image is not available here. */}
						{/* lazy: the tiles on the screen load first. The Stickers panel has 254
						    flags; the first open loaded and drew all of them at the same time.
						    `loading` stands before `src`, or the load starts at once. */}
						{item.imageSrc && <img loading="lazy" src={item.imageSrc} alt="" />}
						{item.needsDownload && (
							<span className="cc-thumb__badge cc-thumb__badge--download" aria-hidden="true">
								<ArrowDown size={11} strokeWidth={CC_ICON_STROKE} />
							</span>
						)}
						{item.badge === "pro" && (
							<span className="cc-thumb__badge cc-thumb__badge--pro" aria-label="Premium">
								◆
							</span>
						)}
						{item.label && <span className="cc-thumb__label">{item.label}</span>}
					</button>
				);
			})}
		</div>
	);
}
