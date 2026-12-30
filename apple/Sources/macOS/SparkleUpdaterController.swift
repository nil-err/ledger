import Combine
import Foundation
import Sparkle

/// Wraps Sparkle 2 (`SPUStandardUpdaterController`) for out-of-App-Store macOS builds.
/// Community unsigned builds leave `SUFeedURL` and `SUPublicEDKey` empty, in which case
/// the updater is never started so the app runs cleanly with zero errors or network calls.
@MainActor
final class SparkleUpdaterController: ObservableObject {
  private let controller: SPUStandardUpdaterController?
  @Published private(set) var canCheckForUpdates: Bool = false

  var isConfigured: Bool {
    controller != nil
  }

  init(bundle: Bundle = .main) {
    guard Self.hasValidConfiguration(in: bundle) else {
      self.controller = nil
      return
    }
    let driver = SPUStandardUpdaterController(
      startingUpdater: true,
      updaterDelegate: nil,
      userDriverDelegate: nil
    )
    self.controller = driver
    self.canCheckForUpdates = driver.updater.canCheckForUpdates
    driver.updater.publisher(for: \.canCheckForUpdates)
      .assign(to: &$canCheckForUpdates)
  }

  func checkForUpdates() {
    controller?.checkForUpdates(nil)
  }

  static func hasValidConfiguration(in bundle: Bundle) -> Bool {
    guard bundle.bundleURL.pathExtension == "app",
          NSClassFromString("XCTestCase") == nil
    else {
      return false
    }

    guard let rawFeed = bundle.object(forInfoDictionaryKey: "SUFeedURL") as? String else {
      return false
    }
    let feed = rawFeed.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !feed.isEmpty,
          let feedURL = URL(string: feed),
          feedURL.scheme?.lowercased() == "https",
          let rawHost = feedURL.host?.lowercased(),
          !rawHost.isEmpty
    else {
      return false
    }
    let host = rawHost.hasSuffix(".") ? String(rawHost.dropLast()) : rawHost
    let placeholderSuffixes = [".example.com", ".example.org", ".example.net", ".example", ".invalid"]
    let placeholderExact: Set<String> = ["example.com", "example.org", "example.net", "example", "invalid", "localhost"]
    if placeholderExact.contains(host) || placeholderSuffixes.contains(where: { host.hasSuffix($0) }) {
      return false
    }

    guard let rawKey = bundle.object(forInfoDictionaryKey: "SUPublicEDKey") as? String else {
      return false
    }
    let key = rawKey.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !key.isEmpty,
          let decoded = Data(base64Encoded: key),
          decoded.count == 32
    else {
      return false
    }

    return true
  }
}
