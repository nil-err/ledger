import Foundation

/// Isolated temporary file manager for QuickLook attachment previews.
/// Path layout: `<tmp>/ledger-quicklook/<sessionGen>/<attachmentID>/<sanitizedFilename>`.
/// Enforces `0600` permissions, excluded from backup, and immediate cleanup on view disappear,
/// account/space switch, logout, 401 expiry, and cold start.
public actor QuickLookTempStore {
  public let baseDirectory: URL

  public static func defaultBaseDirectory() -> URL {
    FileManager.default.temporaryDirectory
      .appendingPathComponent("ledger-quicklook", isDirectory: true)
  }

  public init(baseDirectory: URL = QuickLookTempStore.defaultBaseDirectory()) {
    self.baseDirectory = baseDirectory
  }

  /// Writes downloaded attachment bytes to an isolated preview file with `0600` permissions.
  public func writePreviewFile(
    data: Data,
    attachmentID: String,
    filename: String,
    sessionGen: UInt64
  ) throws -> URL {
    let safeAttachment = Self.sanitizeComponent(attachmentID, fallback: "attachment")
    let safeFilename = Self.sanitizeComponent(filename, fallback: "preview.bin")
    let dir = baseDirectory
      .appendingPathComponent("gen-\(sessionGen)", isDirectory: true)
      .appendingPathComponent(safeAttachment, isDirectory: true)

    let fm = FileManager.default
    try fm.createDirectory(
      at: dir,
      withIntermediateDirectories: true,
      attributes: [.posixPermissions: NSNumber(value: 0o700)]
    )
    let fileURL = dir.appendingPathComponent(safeFilename, isDirectory: false)
    #if os(iOS)
    try data.write(to: fileURL, options: [.atomic, .completeFileProtectionUnlessOpen])
    #else
    try data.write(to: fileURL, options: [.atomic])
    #endif
    try fm.setAttributes([.posixPermissions: NSNumber(value: 0o600)], ofItemAtPath: fileURL.path)

    var mutableURL = fileURL
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    try? mutableURL.setResourceValues(values)
    return fileURL
  }

  /// Immediately wipes preview temp files for a specific session generation.
  public func clearSession(sessionGen: UInt64) {
    let dir = baseDirectory.appendingPathComponent("gen-\(sessionGen)", isDirectory: true)
    try? FileManager.default.removeItem(at: dir)
  }

  /// Immediately wipes all preview temp files (invoked on disappear, logout, 401, and cold start).
  public func clearAll() {
    try? FileManager.default.removeItem(at: baseDirectory)
  }

  /// Synchronous non-actor cleanup helper for cold start or `onDisappear` teardown.
  public nonisolated static func clearAllSynchronously(baseDirectory: URL = QuickLookTempStore.defaultBaseDirectory()) {
    try? FileManager.default.removeItem(at: baseDirectory)
  }

  public static func sanitizeComponent(_ raw: String, fallback: String) -> String {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    let filteredScalars = trimmed.unicodeScalars.filter { scalar in
      scalar.value >= 0x20 && scalar.value != 0x7F && scalar != "/" && scalar != "\\"
    }
    let cleaned = String(String.UnicodeScalarView(filteredScalars))
      .replacingOccurrences(of: "..", with: "_")
    guard !cleaned.isEmpty, cleaned != ".", cleaned != ".." else {
      return fallback
    }
    return String(cleaned.prefix(120))
  }
}
