import type { StorageAdapter } from "./types";

/** iOS 17 answers getDirectoryHandle and getFileHandle only when their folder handle still exists at that
 *  moment, and it does not keep the handle itself. When the memory was cleaned up in between, the call failed
 *  with "InvalidStateError: Context has stopped": of 4 photos chosen together 1 stayed. So the folder
 *  handles stay in this list until the work with them is over. */
const foldersInUse = new Set<FileSystemDirectoryHandle>();

export class OPFSAdapter implements StorageAdapter<File> {
	private directoryName: string;

	constructor(directoryName = "media") {
		this.directoryName = directoryName;
	}

	private async withDirectory<T>(
		work: (directory: FileSystemDirectoryHandle) => Promise<T>,
	): Promise<T> {
		const opfsRoot = await navigator.storage.getDirectory();
		foldersInUse.add(opfsRoot);
		try {
			const directory = await opfsRoot.getDirectoryHandle(this.directoryName, {
				create: true,
			});
			foldersInUse.add(directory);
			try {
				return await work(directory);
			} finally {
				foldersInUse.delete(directory);
			}
		} finally {
			foldersInUse.delete(opfsRoot);
		}
	}

	async get(key: string): Promise<File | null> {
		try {
			return await this.withDirectory(async (directory) => {
				const fileHandle = await directory.getFileHandle(key);
				return await fileHandle.getFile();
			});
		} catch (error) {
			if ((error as Error).name === "NotFoundError") {
				return null;
			}
			throw error;
		}
	}

	async set({
		key,
		value: file,
	}: {
		key: string;
		value: File;
	}): Promise<void> {
		await this.withDirectory(async (directory) => {
			const fileHandle = await directory.getFileHandle(key, { create: true });
			// A phone import stores an empty stand-in here (media/native-import.ts), so there is nothing to write.
			// iOS before 26 has no createWritable: each photo, film and sound went away again right after the
			// import, with no message (report 7f9908ca, iOS 18.7.8).
			if (file.size === 0 && (await fileHandle.getFile()).size === 0) return;
			const writable = await fileHandle.createWritable();

			await writable.write(file);
			await writable.close();
		});
	}

	async remove(key: string): Promise<void> {
		try {
			await this.withDirectory((directory) => directory.removeEntry(key));
		} catch (error) {
			if ((error as Error).name !== "NotFoundError") {
				throw error;
			}
		}
	}

	async list(): Promise<string[]> {
		return this.withDirectory(async (directory) => {
			const keys: string[] = [];

			for await (const name of directory.keys()) {
				keys.push(name);
			}

			return keys;
		});
	}

	async clear(): Promise<void> {
		await this.withDirectory(async (directory) => {
			for await (const name of directory.keys()) {
				await directory.removeEntry(name);
			}
		});
	}

	// Helper method to check OPFS support
	static isSupported(): boolean {
		return "storage" in navigator && "getDirectory" in navigator.storage;
	}
}
