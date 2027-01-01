import AVFoundation
import Foundation

/// Why an import failed, for the page (editor-core `media/import-fault.ts` has the words): `reason` is a word that the
/// page knows, `error` is a short code for a bug report ("PHPhotosErrorDomain 3164"). No name of a file goes out.
///
/// Platform-agnostic like `MediaProbe.swift`, so a macOS program can test it.
public enum ImportFault {
	public static func payload(_ error: Error) -> [String: Any] {
		// The cause is often inside: NSItemProvider wraps the error of Photos, AVFoundation the one of the file system.
		var chain: [NSError] = []
		var next: NSError? = error as NSError
		while let current = next, chain.count < 6 {
			chain.append(current)
			next = current.userInfo[NSUnderlyingErrorKey] as? NSError
		}
		var data: [String: Any] = ["error": chain.map { "\($0.domain) \($0.code)" }.joined(separator: ", ")]
		if let reason = chain.lazy.compactMap(reason(of:)).first { data["reason"] = reason }
		return data
	}

	private static func reason(of error: NSError) -> String? {
		switch (error.domain, error.code) {
		// 3305: PHPhotosError.notEnoughSpace.
		case (NSCocoaErrorDomain, NSFileWriteOutOfSpaceError), (NSPOSIXErrorDomain, Int(ENOSPC)),
		     (AVFoundationErrorDomain, AVError.diskFull.rawValue), ("PHPhotosErrorDomain", 3305):
			return "space"
		// 3164 and 3169: PHPhotosError.networkAccessRequired and .networkError.
		case (NSURLErrorDomain, _), ("CKErrorDomain", _), ("CloudPhotoLibraryErrorDomain", _),
		     ("PHPhotosErrorDomain", 3164), ("PHPhotosErrorDomain", 3169):
			return "cloud"
		// iOS takes the video hardware away when the app goes to the back or the screen goes off (operationInterrupted,
		// mediaServicesWereReset: macOS has no names for them).
		case (AVFoundationErrorDomain, -11847), (AVFoundationErrorDomain, -11819):
			return "stopped"
		// -11880 (invalidSampleCursor) is a film that is cut off: its list names samples that are not there.
		case (AVFoundationErrorDomain, AVError.fileFormatNotRecognized.rawValue), (AVFoundationErrorDomain, -11880),
		     (AVFoundationErrorDomain, AVError.fileFailedToParse.rawValue),
		     (AVFoundationErrorDomain, AVError.decodeFailed.rawValue),
		     (AVFoundationErrorDomain, AVError.decoderNotFound.rawValue):
			return "format"
		default:
			return nil
		}
	}
}
