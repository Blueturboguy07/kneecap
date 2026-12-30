/**
 * Updates inside the Android app, from publikhq.com: the seam to UpdatePlugin.java and PublikUpdate.java.
 * apps/mobile/src/publik/update.tsx draws it. null on an iPhone and on the web: Iris installs the updates of an iPhone.
 */
import { Capacitor, registerPlugin, type PluginListenerHandle } from "@capacitor/core";

export interface UpdateState {
	/** false: the app came from a store. */
	offered: boolean;
	/** The card shows on the main page. */
	card: boolean;
	/** The same for a page where the person asked. */
	settings: boolean;
	step: "none" | "ready" | "allow" | "loading" | "installing" | "failed" | "updated";
	title: string;
	detail: string;
	/** In percent. */
	progress: number;
	/** The version, or the answer to "Check for updates". */
	line: string;
	automatic: boolean;
	automaticDetail: string;
}

export type UpdateAct = "state" | "update" | "later" | "ok" | "check" | "automatic" | "by hand";

export const updatePhone =
	Capacitor.getPlatform() === "android"
		? registerPlugin<{
				act(o: { what: UpdateAct }): Promise<UpdateState>;
				free(o: { free: boolean }): Promise<void>;
				addListener(event: "change", cb: (s: UpdateState) => void): Promise<PluginListenerHandle>;
			}>("Update")
		: null;
