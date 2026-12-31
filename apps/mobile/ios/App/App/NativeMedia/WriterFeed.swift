import AVFoundation

/// Gives a film writer one sample after the other, for the import (`ProxyTranscoder`) and the export (`EdlExporter`).
///
/// It asks the input itself if there is room. It does not use `requestMediaDataWhenReady`: on a busy phone the call of
/// iOS can get lost. The input then says "ready", nothing has failed, but nobody comes back to write the next picture,
/// and the import or the export waits for ever (repeated December 2026 with processors at low priority).
enum WriterFeed {
	/// `next` writes one sample and says false at the end of the source.
	/// `stopped`: the person pressed Cancel. `broken`: the error to throw when the writer has failed.
	static func run(
		_ input: AVAssetWriterInput,
		of writer: AVAssetWriter,
		label: String,
		stopped: @escaping () -> Bool = { false },
		broken: @escaping () -> Error,
		next: @escaping () throws -> Bool
	) async throws {
		try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
			DispatchQueue(label: label).async {
				let result = Result<Void, Error> {
					// One pool for each sample: a long film must not fill the memory.
					while try autoreleasepool(invoking: { () throws -> Bool in
						while !input.isReadyForMoreMediaData {
							if stopped() { return false }
							guard writer.status == .writing else { throw broken() }
							Thread.sleep(forTimeInterval: 0.002)
						}
						return try !stopped() && next()
					}) {}
				}
				input.markAsFinished()
				continuation.resume(with: result)
			}
		}
	}
}
