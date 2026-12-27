import SwiftUI

/// kneecap M3 — native first-run screen (plan M3 item 6: "Native chrome that
/// also satisfies store policy: native splash, native first-run/permissions
/// flow"). This is real native UI, shown BEFORE the WebView ever loads —
/// SceneDelegate.swift routes here on first launch instead of straight to
/// `CAPBridgeViewController`. It is what M3 means by "the app has visible
/// native surface."
///
/// Deliberately requests NO runtime permission here. Plan M4 item 1 chose
/// `PHPickerViewController` specifically because "it runs out-of-process" and
/// "requires no usage-description" — calling
/// `PHPhotoLibrary.requestAuthorization` from this screen would force a
/// broad-grant prompt the chosen import path was designed to avoid entirely.
/// This is a primer (explains what's ahead and that everything stays local),
/// not a permission gate. Info.plist carries only the usage strings for APIs
/// the app really calls: `NSPhotoLibraryAddUsageDescription` (export to
/// Photos) and `NSSpeechRecognitionUsageDescription` (on-device captions).
/// `NSCameraUsageDescription` is only for Take Photo in a bug report. No code
/// uses the microphone, so its string is gone (App Store guideline 5.1.1(iii)).
///
/// Shown by `PublikGatePlugin.showFirstRun`, which the web app calls after
/// "Sign in with publik": the gate is the first screen of a new install.
struct FirstRunView: View {
    let onFinish: () -> Void
    /// The bug button: the page "Report a Bug" is in the web app under this screen.
    let onReport: () -> Void

    var body: some View {
        ZStack {
            Color(red: 0x0A / 255, green: 0x0A / 255, blue: 0x0A / 255)
                .ignoresSafeArea()

            VStack(spacing: 24) {
                Spacer()

                Text("publik kneecap")
                    .font(.system(size: 34, weight: .bold))
                    .foregroundColor(.white)

                VStack(alignment: .leading, spacing: 16) {
                    permissionRow(
                        title: "Photos & Videos",
                        detail: "To import clips from your library onto the timeline. Everything stays on this device."
                    )
                    permissionRow(
                        title: "Offline by design",
                        detail: "Editing, effects, and export all run locally — publik kneecap never uploads your media."
                    )
                }
                .padding(20)
                .background(Color(red: 0x1E / 255, green: 0x1E / 255, blue: 0x1E / 255))
                .cornerRadius(12)
                .padding(.horizontal, 24)

                Spacer()

                Button(action: handleGetStarted) {
                    Text("Get Started")
                        .font(.system(size: 17, weight: .semibold))
                        .foregroundColor(.white)
                        .frame(maxWidth: .infinity)
                        .frame(height: 50)
                        // Fixer pass: was 0x4E4AFF, a pre-B1 blue-violet
                        // accent written at M3, before the ratified B1
                        // directive (the cyan #00CAE0 accent). First-run
                        // chrome isn't in B1's splash/name/icon exception
                        // list, and packages/mobile-ui/src/tokens.css's
                        // --cc-accent has used #00CAE0 since M6 — this
                        // brings the one other native accent surface (see
                        // colors.xml on Android) in line with it.
                        .background(Color(red: 0x00 / 255, green: 0xCA / 255, blue: 0xE0 / 255))
                        .cornerRadius(12)
                }
                .padding(.horizontal, 24)
                .padding(.bottom, 32)
            }
        }
        .overlay(alignment: .topTrailing) {
            Button(action: onReport) {
                Image(systemName: "ladybug")
                    .font(.system(size: 17))
                    .foregroundColor(.white)
                    .frame(width: 36, height: 36)
                    .background(Circle().fill(Color(red: 0x26 / 255, green: 0x26 / 255, blue: 0x26 / 255)))
                    .contentShape(Circle().inset(by: -4))
            }
            .accessibilityLabel("Report a Bug")
            .padding(.top, 12)
            .padding(.trailing, 16)
        }
    }

    private func permissionRow(title: String, detail: String) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(title)
                .font(.system(size: 15, weight: .semibold))
                .foregroundColor(.white)
            Text(detail)
                .font(.system(size: 13))
                .foregroundColor(Color(red: 0x8B / 255, green: 0x8A / 255, blue: 0x90 / 255))
        }
    }

    private func handleGetStarted() {
        UserDefaults.standard.set(true, forKey: FirstRunView.completedDefaultsKey)
        onFinish()
    }

    static let completedDefaultsKey = "kneecap.hasCompletedFirstRun"
}
